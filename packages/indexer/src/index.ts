import { ParseCache, versionStamp } from './cache.ts';
import { scanSecrets } from './secrets.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { type GraphDb, fileContentHash } from '@saguri/core';
import { FileParser, ParserPool, type ParseOutcome } from '@saguri/parse';
import type { Registry } from '@saguri/registry';

import { discover, statFile } from './discovery.ts';
import { provenanceClassifier, type Provenance } from './provenance.ts';
import { Writer, type WriteStats } from './writer.ts';

export { discover, statFile } from './discovery.ts';
export { provenanceClassifier } from './provenance.ts';
export { Writer, type WriteStats } from './writer.ts';

const POOL_WORKER_URL = new URL(import.meta.url.endsWith('.ts') ? './pool-worker.ts' : './pool-worker.js', import.meta.url);

export interface IndexOptions {
  root: string;
  registry: Registry;
  db: GraphDb;
  /** Re-index everything, ignoring content hashes. */
  full?: boolean;
  onProgress?: (done: number, total: number) => void;
  /**
   * Parse across a persistent worker pool instead of the main thread.
   * `true` sizes the pool to the machine; a number pins the worker count.
   * Off by default: existing callers (tests, embedders) get the exact single-
   * threaded behavior they always had unless they opt in.
   */
  parallel?: boolean | number;
}

export interface IndexReport {
  root: string;
  discovered: number;
  parsed: number;
  unchanged: number;
  removed: number;
  /** Non-source files recorded for framework packs to read. */
  auxiliary: number;
  /** Machine-generated files recorded but not parsed, with their paths. */
  generated: string[];
  /** How many files of each provenance the tree holds. */
  provenance: Record<Provenance, number>;
  failed: { path: string; error: string }[];
  withSyntaxErrors: number;
  stats: WriteStats;
  seconds: number;
  truncated: boolean;
  /** Paths reparsed or removed this run -- the input to incremental relink. */
  changedPaths: string[];
  /** True when everything was reparsed because the extractors changed. */
  extractorsChanged: boolean;
  stamp: string;
  cacheHits: number;
  added: number;
  changed: number;
  flaggedSecrets: string[];
  timings: Record<string, number>;
}

/**
 * Whether a file is machine-generated rather than written.
 *
 * Two signals, both about the file rather than about where it sits: the naming
 * convention every bundler uses, and line geometry -- generated output has no
 * reason to wrap. A hand-written file with one very long line is possible and
 * would cost its own symbols; a bundle mistaken for source costs every *other*
 * file's resolution, because its minified identifiers join the candidate set for
 * every name in the repository.
 */
function isGenerated(path: string, source: string): boolean {
  if (/\.min\.[a-z]+$/i.test(path) || /[.-](bundle|packed|compiled)\.[a-z]+$/i.test(path)) return true;
  if (/\.map$/i.test(path)) return true;

  // Cheap geometry, on a prefix: a bundle declares itself in its first lines.
  //
  // Both conditions matter, and the second was learned the hard way. One very
  // long line is normal in hand-written code -- WordPress's
  // twentytwentyone/block-patterns.php has a 6,808-character line of pattern
  // markup, and SimplePie's Parser.php a 6,618-character regex, and skipping
  // either would silently drop real source. What a bundle has is long lines
  // *throughout*: d3.js averages 32,000 characters per line where those two
  // average 147 and 52.
  const head = source.slice(0, 64_000);
  const lines = head.split('\n');
  if (lines.length < 2) return head.length > 5_000;

  const lengths = lines.map((line) => line.length).sort((a, b) => a - b);
  const longest = lengths[lengths.length - 1]!;
  const median = lengths[Math.floor(lengths.length / 2)]!;
  // The median, not the average: one enormous line drags an average past any
  // threshold, and the whole point is to keep a file that has exactly one.
  // Erring toward parsing is deliberate -- a bundle this misses is caught by its
  // name, while a source file this skips disappears without a trace.
  return longest > 5_000 && median > 1_000;
}

/**
 * A signature of the extractors that produced an index.
 *
 * Derived from the pack code itself rather than from a version constant, so it
 * cannot be forgotten: change what a pack extracts and the signature changes
 * with it. A build that mangles function sources still yields one stable value
 * per build, which errs toward reparsing -- the safe direction.
 */
function extractorSignature(
  languages: readonly { id: string; extract: unknown }[],
): string {
  const parts = languages
    .map((language) => `${language.id}:${fileContentHash(String(language.extract))}`)
    .sort();
  return fileContentHash(parts.join('|'));
}

/**
 * Index a repository.
 *
 * Incremental by content hash: unchanged files are skipped entirely, deleted
 * files are dropped by cascade. Note this is incremental *parsing* only --
 * resolution is a separate phase (M2) with its own dependency-driven
 * incrementality, which is the part prototype never had.
 */
export async function index(options: IndexOptions): Promise<IndexReport> {
  const started = performance.now();
  const { root, registry, db } = options;

  const languages = registry
    .packs()
    .flatMap((pack) => pack.languages ?? [])
    .map((language) => ({ id: language.id, grammarPath: language.grammarPath, extract: language.extract }));

  if (languages.length === 0) throw new Error('no language packs registered');

  const discoverStarted=performance.now();
  const found = discover({
    root,
    extensions: registry.extensions(),
    extraPatterns: registry.fileReaderPatterns(),
  });

  const discoverySeconds=(performance.now()-discoverStarted)/1000;
  const previous = new Map(
    db.db
      .query<{ path: string; content_hash: string }, []>('SELECT path, content_hash FROM files')
      .all()
      .map((r) => [r.path, r.content_hash] as const),
  );

  // An unchanged file skipped by content hash keeps whatever the *previous*
  // build's extractors produced. Upgrade saguri and every file in the repository
  // is unchanged, so a stale index survives silently and the numbers it reports
  // are the old code's. Comparing a signature of the extractors themselves is
  // what makes that impossible -- and reparsing WordPress core costs 3.5s, which
  // is not a price worth being wrong for.
  const classify = provenanceClassifier(registry.provenanceRules(root));
  const signature = versionStamp(languages);
  const cache = new ParseCache(root);
  const stamped = db.getMeta('extractor_signature');
  // A fresh index has nothing to invalidate, and saying "reparsed everything" on
  // a first run is noise rather than news.
  const extractorsChanged = stamped !== null && stamped !== signature;
  const full = options.full === true || extractorsChanged;

  const dirtyCount=found.paths.filter((path)=>{if(full||!previous.has(path))return true;try{return previous.get(path)!==fileContentHash(readFileSync(join(root,path),'utf8'));}catch{return true;}}).length;
  const requested=typeof options.parallel==='number'?options.parallel:8;
  const pool=options.parallel && dirtyCount>1 ? await ParserPool.create(POOL_WORKER_URL,{size:Math.min(requested,dirtyCount)}) : null;
  const parser=dirtyCount>0&&!pool?await FileParser.create(languages):null;

  const report: IndexReport = {
    root,
    discovered: found.paths.length,
    parsed: 0,
    unchanged: 0,
    removed: 0,
    generated: [],
    provenance: { first_party: 0, third_party: 0, platform: 0, generated: 0 },
    extractorsChanged,
    stamp: signature, cacheHits: 0, added: 0, changed: 0, flaggedSecrets: [], timings: {},
    auxiliary: 0,
    failed: [],
    withSyntaxErrors: 0,
    stats: { files: 0, scopes: 0, symbols: 0, bindings: 0, refs: 0, duplicateQnames: 0, crossFileCollisions: 0 },
    seconds: 0,
    truncated: found.truncated,
    changedPaths: [],
  };

  const writer = new Writer(db);
  const present = new Set([...found.paths, ...found.auxiliary]);

  // Phase 1: read, hash, and classify every file -- all cheap and
  // synchronous -- then parse+extract, the one part worth spreading across a
  // worker pool. Collected into `prepared`, indexed exactly like
  // `found.paths`, so phase 2 can write in that same order regardless of which
  // order the pool's workers actually finished in: write order is what the
  // determinism guarantee (byte-identical output across runs) depends on, and
  // the pool completes files out of order by design.
  type Prepared =
    | { kind: 'skip' }
    | { kind: 'failed'; path: string; error: string }
    | { kind: 'unchanged' }
    | { kind: 'generated'; path: string; hash: string; size: number; mtime: number | null }
    | {
        kind: 'parsed';
        path: string;
        hash: string;
        size: number;
        mtime: number | null;
        languageId: string;
        outcome: ParseOutcome;
      };

  const prepared: Prepared[] = [];
  const pending: Promise<void>[] = [];
  let done = 0;
  const total = found.paths.length;
  const tick = () => {
    done++;
    options.onProgress?.(done, total);
  };

  let writeSeconds=0;
  const parsingStarted=performance.now();
  const writePrepared = () => {
    const writeStarted=performance.now();
    db.transaction(() => {
    for (const entry of prepared) {
      switch (entry.kind) {
        case 'skip':
          continue;
        case 'failed':
          report.failed.push({ path: entry.path, error: entry.error });
          continue;
        case 'unchanged':
          report.unchanged++;
          continue;
        case 'generated':
          writer.writeAuxiliary({
            path: entry.path,
            contentHash: entry.hash,
            size: entry.size,
            mtime: entry.mtime,
            provenance: 'generated',
          });
          report.generated.push(entry.path);
          report.provenance.generated++;
          continue;
        case 'parsed':
          try {
            if (entry.outcome.hasErrors) report.withSyntaxErrors++;
            const provenance = classify(entry.path);
            db.db.run('INSERT OR REPLACE INTO file_health VALUES(?,?,?)', [entry.path, Number(entry.outcome.hasErrors), JSON.stringify(report.flaggedSecrets.includes(entry.path))]);
            writer.write({
              path: entry.path,
              lang: entry.languageId,
              contentHash: entry.hash,
              size: entry.size,
              mtime: entry.mtime,
              result: entry.outcome.result,
              provenance,
            });
            report.provenance[provenance]++;
            report.changedPaths.push(entry.path);
            report.parsed++;
          } catch (error) {
            // A write failure is a file failure too, exactly like a parse
            // failure -- it must not abort the whole index.
            report.failed.push({ path: entry.path, error: (error as Error).message });
          }
          continue;
      }
    }

    });
    writeSeconds+=(performance.now()-writeStarted)/1000;
    prepared.length = 0;
  };
  db.transaction(() => {
    for (const path of previous.keys()) if (!present.has(path)) {
      writer.removeFile(path);
      db.db.run('DELETE FROM file_health WHERE path=?', [path]);
      report.changedPaths.push(path); report.removed++;
    }
  });
  for (let i = 0; i < total; i++) {
    const slot = prepared.length;
    const path = found.paths[i]!;
    const language = registry.languageForPath(path);
    if (!language) {
      prepared[slot] = { kind: 'skip' };
      tick();
      continue;
    }

    let source: string;
    let stat;
    try {
      source = readFileSync(join(root, path), 'utf8');
      stat = statFile(root, path);
    } catch (error) {
      prepared[slot] = { kind: 'failed', path, error: (error as Error).message };
      tick();
      continue;
    }

    const hash = fileContentHash(source);
    if (!full && previous.get(path) === hash) {
      prepared[slot] = { kind: 'unchanged' };
      tick();
      continue;
    }

    const size = stat?.size ?? source.length;
    const mtime = stat?.mtime ?? null;

    // A minified bundle is not source. `assets/src/libs/d3.js` in one
    // WordPress plugin contributes 6,412 symbols named `Zn`, `a` and `Ru` --
    // 38% of that repository's references live in six vendored bundles, and
    // every one of those names is a candidate the name rungs have to consider.
    // Recorded so it is visible in the index, never parsed.
    if (isGenerated(path, source) || classify(path) === 'generated') {
      prepared[slot] = { kind: 'generated', path, hash, size, mtime };
      tick();
      continue;
    }

    const languageId = language.id;
    if (previous.has(path)) report.changed++; else report.added++;
    const scanned = scanSecrets(source);
    source = scanned.source;
    if (scanned.fingerprints.length) report.flaggedSecrets.push(path);
    // Extraction uses file coordinates and file-symbol names; adapt those on cache reuse.
    const key = `${languageId}:${hash}:${signature}`;
    const cached = cache.get(key);
    if (cached) {
      report.cacheHits++;
      const original = cached.result.symbols.find((symbol) => symbol.kind === 'file')?.qname;
      for (const symbol of cached.result.symbols) {
        if (symbol.kind === 'file') { symbol.name = path.split('/').pop() ?? path; symbol.qname = path; }
        else if (original && symbol.qname.startsWith(original + ':')) symbol.qname = path + symbol.qname.slice(original.length);
      }
    }
    prepared[slot] = { kind: 'skip' };
    const parseOne = cached ? Promise.resolve(cached) : Promise.resolve().then(() => pool
      ? pool.parse({ path, source, languageId })
      : parser!.parse({ path, source, languageId }));
    pending.push(
      parseOne.then(
        (outcome) => {
          if (!cached) cache.set(key, outcome);
          prepared[slot] = { kind: 'parsed', path, hash, size, mtime, languageId, outcome };
          tick();
        },
        (error) => {
          // One malformed file must not abort a whole index.
          prepared[slot] = { kind: 'failed', path, error: (error as Error).message };
          tick();
        },
      ),
    );
    if (pending.length >= 64) { await Promise.all(pending); pending.length = 0; writePrepared(); }
  }

  await Promise.all(pending);
  writePrepared();
  await pool?.close();

  db.transaction(() => {
    // Non-source files a pack asked for -- schema and configuration. Recorded
    // with no language and never parsed; a framework pass reads them directly.
    for (const path of found.auxiliary) {
      try {
        const source = readFileSync(join(root, path), 'utf8');
        const hash = fileContentHash(source);
        if (!full && previous.get(path) === hash) continue;
        const stat = statFile(root, path);
        writer.writeAuxiliary({
          path,
          contentHash: hash,
          size: stat?.size ?? source.length,
          mtime: stat?.mtime ?? null,
          provenance: classify(path),
        });
        report.auxiliary++;
        report.changedPaths.push(path);
      } catch (error) {
        report.failed.push({ path, error: (error as Error).message });
      }
    }

    db.setMeta('indexed_at', String(Date.now()));
    db.setMeta('root', root);
    db.setMeta('extractor_signature', signature);
    db.setMeta('stamp', signature);
    db.setMeta('verification', JSON.stringify({ parse_errors: db.db.prepare('SELECT count(*) count FROM file_health WHERE syntax_errors=1').get(), failed: report.failed, flagged_secrets: db.db.prepare("SELECT path FROM file_health WHERE secrets='true' ORDER BY path").all(), zero_symbol_files: db.db.query<{count:number}, []>("SELECT count(*) count FROM files f WHERE f.lang IS NOT NULL AND NOT EXISTS (SELECT 1 FROM symbols s WHERE s.file_id=f.id AND s.kind != 'file')").get()?.count ?? 0 }));
    if (report.changedPaths.length) db.setMeta('clusters_stale', 'true');
  });

  report.stats = writer.stats;
  report.timings.discover=discoverySeconds;
  report.timings.write=writeSeconds;
  report.timings.read_hash_parse=(performance.now()-parsingStarted)/1000-writeSeconds;
  report.timings.parse_write = (performance.now() - started) / 1000;
  report.seconds = (performance.now() - started) / 1000;
  return report;
}
