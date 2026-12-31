import { ParseCache, versionStamp } from './cache.ts';
import { scanSecrets } from './secrets.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as yieldToWorkers } from 'node:timers/promises';

import { type GraphDb, fileContentHash, withoutLocalPaths } from '@saguri/core';
import { FileParser, ParserPool, type ParseOutcome } from '@saguri/parse';
import type { Registry, ProvenanceRule } from '@saguri/registry';

import { statFile } from './discovery.ts';
import { discoverIndexInputs, type SkippedByRule } from './selection.ts';
import {
  provenanceClassifier,
  effectiveProvenanceRules,
  provenanceRulesSignature,
  type Provenance,
} from './provenance.ts';
import { Writer, type WriteStats } from './writer.ts';
import type { ResolutionChanges } from './impact.ts';

export { discover, statFile } from './discovery.ts';
export { provenanceClassifier, effectiveProvenanceRules, provenanceSignature } from './provenance.ts';
export {
  discoverIndexInputs,
  readInventoryHeader,
  type SkippedFile,
  type SkippedByRule,
} from './selection.ts';
export { Writer, type WriteStats } from './writer.ts';

const POOL_WORKER_URL = new URL(
  import.meta.url.endsWith('.ts') ? './pool-worker.ts' : './pool-worker.js',
  import.meta.url,
);

export interface IndexOptions {
  root: string;
  registry: Registry;
  db: GraphDb;
  /** Re-index everything, ignoring content hashes. */
  full?: boolean;
  onProgress?: (done: number, total: number) => void;
  /** Signature already computed by the caller for this same registry. */
  extractionStamp?: string;
  /**
   * Parse across a persistent worker pool instead of the main thread.
   * `true` allows up to eight workers; a number caps the worker count.
   * Off by default: existing callers (tests, embedders) get the exact single-
   * threaded behavior they always had unless they opt in.
   */
  parallel?: boolean | number;
  /** Ordered ownership overrides, after checked-in .saguri.json rules. */
  provenanceRules?: readonly ProvenanceRule[];
}

export interface IndexReport {
  root: string;
  discovered: number;
  skipped_by_rule: SkippedByRule;
  /** Discovery or inventory headers changed outside the indexed graph. */
  inventoryChanged: boolean;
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
  parseWorkers: number;
  added: number;
  changed: number;
  flaggedSecrets: string[];
  timings: Record<string, number>;
  resolutionChanges?: ResolutionChanges;
  removedSymbols?: string[];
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
function extractorSignature(languages: readonly { id: string; extract: unknown }[]): string {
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
 * incrementality.
 */
export async function index(options: IndexOptions): Promise<IndexReport> {
  const started = performance.now();
  const { root, registry, db } = options;

  const languages = registry
    .packs()
    .flatMap((pack) => pack.languages ?? [])
    .map((language) => ({
      id: language.id,
      grammarPath: language.grammarPath,
      extract: language.extract,
      ...(language.nativeGrammar ? { nativeGrammar: language.nativeGrammar } : {}),
    }));

  if (languages.length === 0) throw new Error('no language packs registered');

  const discoverStarted = performance.now();
  const provenanceRules = effectiveProvenanceRules(root, registry, options.provenanceRules);
  const found = discoverIndexInputs(root, registry, provenanceRules);

  const discoverySeconds = (performance.now() - discoverStarted) / 1000;
  const stored = db.db
    .query<{ path: string; content_hash: string; lang: string | null; provenance: string }, []>(
      'SELECT path, content_hash, lang, provenance FROM files',
    )
    .all();
  const previous = new Map(stored.map((r) => [r.path, r.content_hash] as const));
  // An opt-in rule can move an unchanged file between source and auxiliary
  // (`build/hooks.py`): its hash still matches, but what was recorded for it
  // does not. Source rows carry a language unless recorded as generated;
  // auxiliary rows never do.
  const recordedAsAuxiliary = new Set(
    stored.filter((r) => r.lang === null && r.provenance !== 'generated').map((r) => r.path),
  );
  const recordedAsSource = new Set(stored.filter((r) => r.lang !== null).map((r) => r.path));

  // An unchanged file skipped by content hash keeps whatever the *previous*
  // build's extractors produced. Upgrade saguri and every file in the repository
  // is unchanged, so a stale index survives silently and the numbers it reports
  // are the old code's. Comparing a signature of the extractors themselves is
  // what makes that impossible -- and reparsing WordPress core costs 3.5s, which
  // is not a price worth being wrong for.
  const classify = provenanceClassifier(provenanceRules);
  const provenanceSignature = provenanceRulesSignature(provenanceRules);
  const signature = options.extractionStamp ?? versionStamp(languages);
  const cache = new ParseCache(root);
  const stamped = db.getMeta('extractor_signature');
  // A fresh index has nothing to invalidate, and saying "reparsed everything" on
  // a first run is noise rather than news. Files without a signature were left by
  // a run that stopped before finishing, possibly by another version.
  const extractorsChanged = stored.length > 0 && stamped !== signature;
  const ownershipChanged = db.getMeta('provenance_signature') !== provenanceSignature;
  const full = options.full === true || extractorsChanged;

  const failedBefore = new Set<string>(
    (JSON.parse(db.getMeta('verification') ?? '{}').failed ?? []).map(
      (failure: { path: string }) => failure.path,
    ),
  );
  const unchangedPaths = new Set<string>();
  const ownershipTransitions = new Set<string>();
  const dirtySources = new Map<string, { source: string; hash: string }>();
  const dirtyPaths = found.paths.filter((path) => {
    if (full || !previous.has(path) || failedBefore.has(path)) return true;
    if (recordedAsAuxiliary.has(path)) {
      ownershipTransitions.add(path);
      return true;
    }
    try {
      if (ownershipChanged) {
        const old = db.db.prepare('SELECT provenance,lang FROM files WHERE path=?').get(path) as {
          provenance: string;
          lang: string | null;
        };
        if ((old.provenance === 'generated') !== (classify(path) === 'generated')) {
          ownershipTransitions.add(path);
          return true;
        }
      }
      const source = readFileSync(join(root, path), 'utf8'),
        hash = fileContentHash(source);
      if (previous.get(path) === hash) {
        unchangedPaths.add(path);
        return false;
      }
      if (dirtySources.size < 64 && source.length < 2_000_000) dirtySources.set(path, { source, hash });
      return true;
    } catch {
      return true;
    }
  });
  const dirtyCount = dirtyPaths.length;
  const sourcePaths = dirtyPaths.filter(
    (path) =>
      classify(path) !== 'generated' && !/\.min\.[a-z]+$|[.-](bundle|packed|compiled)\.[a-z]+$/i.test(path),
  );
  const languageIds = [
    ...new Set(
      sourcePaths.map((path) => registry.languageForPath(path)?.id).filter((id): id is string => !!id),
    ),
  ];
  const requested = typeof options.parallel === 'number' ? options.parallel : 8;
  if (!Number.isInteger(requested) || requested < 1 || requested > 64)
    throw new Error('workers must be an integer between 1 and 64');
  const dirtyBytes = sourcePaths.reduce((total, path) => total + (statFile(root, path)?.size ?? 0), 0);
  const parallelWork = sourcePaths.length > 1 && (sourcePaths.length >= 32 || dirtyBytes >= 256 * 1024);
  const pool =
    options.parallel && parallelWork
      ? await ParserPool.create(POOL_WORKER_URL, {
          size: Math.min(requested, 4, Math.max(2, Math.ceil(sourcePaths.length / 8))),
          languageIds,
        })
      : null;
  const parser =
    dirtyCount > 0 && !pool
      ? await FileParser.create(languages.filter((language) => languageIds.includes(language.id)))
      : null;

  const report: IndexReport = {
    root,
    discovered: found.discovered,
    skipped_by_rule: found.skipped_by_rule,
    inventoryChanged: db.getMeta('skipped_signature') !== found.skippedSignature,
    parsed: 0,
    unchanged: 0,
    removed: 0,
    generated: [],
    provenance: { first_party: 0, third_party: 0, platform: 0, generated: 0, test: 0 },
    extractorsChanged,
    stamp: signature,
    cacheHits: 0,
    parseWorkers: pool?.workers.length ?? 0,
    added: 0,
    changed: 0,
    flaggedSecrets: [],
    timings: {},
    auxiliary: 0,
    failed: [],
    withSyntaxErrors: 0,
    stats: {
      files: 0,
      scopes: 0,
      symbols: 0,
      bindings: 0,
      refs: 0,
      duplicateQnames: 0,
      crossFileCollisions: 0,
    },
    seconds: 0,
    truncated: found.truncated,
    changedPaths: [],
  };

  const writer = new Writer(db);
  // Everything is linked again, and listing every file's dependents can run out of memory.
  writer.impact.changes.global = full;
  const present = new Set([...found.paths, ...found.auxiliary]);

  // Parse workers may finish out of order, but the single SQLite writer must
  // consume files in discovery order. Keep one ready batch and dispatch one
  // bounded lookahead batch before writing it. Workers then parse while the
  // main thread writes; main-thread parsing keeps the single-batch path.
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

  type Batch = {
    prepared: Prepared[];
    pending: Promise<void>[];
    completion?: Promise<void>;
    workerTasks: number;
    failed?: boolean;
    error?: unknown;
  };
  const emptyBatch = (): Batch => ({ prepared: [], pending: [], workerTasks: 0 });
  let active = emptyBatch();
  let nextPath = 0;
  let done = 0;
  const total = found.paths.length;
  const tick = () => {
    done++;
    options.onProgress?.(done, total);
  };

  let writeSeconds = 0;
  const parsingStarted = performance.now();
  const writePrepared = async (prepared: Prepared[], overlap: boolean) => {
    const writeStarted = performance.now();
    const apply = async () => {
      let sliceStarted = performance.now();
      for (const entry of prepared) {
        // Worker results drive the pool's next-task dispatch on this thread.
        // Yield between complete file writes so a long batch cannot starve that
        // dispatch. The outer transaction stays open, each file's savepoint does
        // not. Neither worker callbacks nor cache writes use this connection.
        if (overlap && performance.now() - sliceStarted >= 8) {
          await yieldToWorkers();
          sliceStarted = performance.now();
        }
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
            report.changedPaths.push(entry.path);
            db.db.run('DELETE FROM file_health WHERE path=?', [entry.path]);
            report.provenance.generated++;
            continue;
          case 'parsed':
            try {
              if (entry.outcome.hasErrors) report.withSyntaxErrors++;
              const provenance = classify(entry.path);
              writer.write({
                path: entry.path,
                lang: entry.languageId,
                contentHash: entry.hash,
                size: entry.size,
                mtime: entry.mtime,
                result: entry.outcome.result,
                provenance,
              });
              db.db.run('INSERT OR REPLACE INTO file_health VALUES(?,?,?)', [
                entry.path,
                Number(entry.outcome.hasErrors),
                JSON.stringify(report.flaggedSecrets.includes(entry.path)),
              ]);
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
    };
    // An unchanged/failed-only batch needs reporting, not a SQLite transaction.
    if (prepared.some((entry) => entry.kind === 'parsed' || entry.kind === 'generated'))
      await db.transactionAsync(apply);
    else await apply();
    writeSeconds += (performance.now() - writeStarted) / 1000;
    prepared.length = 0;
  };
  const prepareBatch = (batch: Batch) => {
    const { prepared, pending } = batch;
    for (let count = 0; nextPath < total && count < 64; count++) {
      const slot = prepared.length;
      const path = found.paths[nextPath++]!;
      const language = registry.languageForPath(path);
      if (!language) {
        prepared[slot] = { kind: 'skip' };
        tick();
        continue;
      }
      if (unchangedPaths.has(path)) {
        prepared[slot] = { kind: 'unchanged' };
        tick();
        continue;
      }

      let source: string;
      let stat;
      try {
        source = dirtySources.get(path)?.source ?? readFileSync(join(root, path), 'utf8');
        dirtySources.delete(path);
        stat = statFile(root, path);
      } catch (error) {
        prepared[slot] = { kind: 'failed', path, error: (error as Error).message };
        tick();
        continue;
      }

      const hash = fileContentHash(source);
      if (
        !full &&
        !ownershipTransitions.has(path) &&
        !failedBefore.has(path) &&
        previous.get(path) === hash
      ) {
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
      if (previous.has(path)) report.changed++;
      else report.added++;
      const scanned = scanSecrets(source);
      source = scanned.source;
      if (scanned.fingerprints.length) report.flaggedSecrets.push(path);
      if (language.prepare) source = language.prepare(source);
      // Extraction uses file coordinates and file-symbol names; adapt those on cache reuse.
      const key = `${languageId}:${hash}:${signature}`;
      const cached = cache.get(key);
      if (cached) {
        report.cacheHits++;
        const original = cached.result.symbols.find((symbol) => symbol.kind === 'file')?.qname;
        for (const scope of cached.result.scopes) {
          if (scope.kind === 'file') scope.name = path;
          else if (original && scope.name?.startsWith(original + ':'))
            scope.name = path + scope.name.slice(original.length);
        }
        for (const symbol of cached.result.symbols) {
          if (symbol.kind === 'file') {
            symbol.name = path.split('/').pop() ?? path;
            symbol.qname = path;
          } else if (original && symbol.qname.startsWith(original + ':'))
            symbol.qname = path + symbol.qname.slice(original.length);
        }
      }
      prepared[slot] = { kind: 'skip' };
      // Dispatch now: deferring pool.parse to a microtask would leave workers
      // idle throughout the synchronous write of the previous batch.
      const parseOne = cached
        ? Promise.resolve(cached)
        : pool
          ? pool.parse({ path, source, languageId })
          : Promise.resolve().then(() => parser!.parse({ path, source, languageId }));
      if (!cached && pool) batch.workerTasks++;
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
    }
    // Observe rejection immediately, including while the previous batch yields.
    // Re-throw at consumption; a lookahead cache/progress failure must not become
    // an unhandled rejection or let an incomplete batch enter the writer.
    batch.completion = Promise.all(pending).then(
      () => {},
      (error: unknown) => {
        batch.failed = true;
        batch.error = error;
      },
    );
  };
  try {
    db.transaction(() => {
      for (const path of previous.keys())
        if (!present.has(path)) {
          writer.removeFile(path);
          db.db.run('DELETE FROM file_health WHERE path=?', [path]);
          report.changedPaths.push(path);
          report.removed++;
        }
    });
    prepareBatch(active);
    while (active.prepared.length) {
      await active.completion;
      if (active.failed) throw active.error;
      const ready = active;
      // Install the next batch before preparing it so cleanup also owns tasks
      // dispatched before a synchronous preparation/write failure.
      active = emptyBatch();
      if (pool) prepareBatch(active);
      await writePrepared(ready.prepared, !!pool && active.workerTasks > 0);
      if (!pool) prepareBatch(active);
    }
  } finally {
    const settled = Promise.allSettled(active.pending);
    await pool?.close();
    await settled;
    parser?.close();
  }

  db.transaction(() => {
    // Non-source files a pack asked for -- schema and configuration. Recorded
    // with no language and never parsed; a framework pass reads them directly.
    for (const path of found.auxiliary) {
      try {
        const source = readFileSync(join(root, path), 'utf8');
        const hash = fileContentHash(source);
        if (!full && !recordedAsSource.has(path) && previous.get(path) === hash) continue;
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

    if (ownershipChanged)
      for (const row of db.db.prepare('SELECT path,provenance FROM files').all() as {
        path: string;
        provenance: string;
      }[]) {
        const provenance = classify(row.path);
        // Preserve content-based generated detection when ownership did not explicitly change it.
        if (row.provenance === 'generated' && provenance !== 'generated') continue;
        if (provenance !== row.provenance) {
          db.db.run('UPDATE files SET provenance=? WHERE path=?', [provenance, row.path]);
          if (!report.changedPaths.includes(row.path)) report.changedPaths.push(row.path);
        }
      }
    report.failed = withoutLocalPaths(report.failed, root);
    db.setMeta('indexed_at', String(Date.now()));
    db.setMeta('extractor_signature', signature);
    db.setMeta('provenance_signature', provenanceSignature);
    db.setMeta('provenance_overrides', JSON.stringify(options.provenanceRules ?? []));
    db.setMeta('skipped_files', JSON.stringify(found.skipped));
    db.setMeta('skipped_by_rule', JSON.stringify(found.skipped_by_rule));
    db.setMeta('skipped_signature', found.skippedSignature);
    db.setMeta('stamp', signature);
    db.setMeta(
      'verification',
      JSON.stringify({
        parse_errors: db.db.prepare('SELECT count(*) count FROM file_health WHERE syntax_errors=1').get(),
        failed: report.failed,
        flagged_secrets: db.db
          .prepare("SELECT path FROM file_health WHERE secrets='true' ORDER BY path")
          .all(),
        zero_symbol_files:
          db.db
            .query<{ count: number }, []>(
              "SELECT count(*) count FROM files f WHERE f.lang IS NOT NULL AND NOT EXISTS (SELECT 1 FROM symbols s WHERE s.file_id=f.id AND s.kind != 'file')",
            )
            .get()?.count ?? 0,
      }),
    );
    if (report.changedPaths.length) db.setMeta('clusters_stale', 'true');
  });

  report.stats = writer.stats;
  report.resolutionChanges = writer.impact.changes;
  report.removedSymbols = writer.removedSymbols;
  report.timings.discover = discoverySeconds;
  report.timings.write = writeSeconds;
  report.timings.read_hash_parse = (performance.now() - parsingStarted) / 1000 - writeSeconds;
  report.timings.parse_write = (performance.now() - started) / 1000;
  report.seconds = (performance.now() - started) / 1000;
  return report;
}
