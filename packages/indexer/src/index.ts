import { ParseCache, versionStamp } from './cache.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { type GraphDb, fileContentHash, withoutLocalPaths } from '@saguri/core';
import { FileParser, ParserPool, type Extractor, type LanguageSpec } from '@saguri/parse';
import type { Registry, ProvenanceRule } from '@saguri/registry';

import { statFile } from './discovery.ts';
import { discoverIndexInputs } from './selection.ts';
import {
  provenanceClassifier,
  effectiveProvenanceRules,
  provenanceRulesSignature,
  type Provenance,
} from './provenance.ts';
import { Batches } from './batches.ts';
import { Changes } from './changes.ts';
import { type IndexReport, startReport } from './report.ts';
import { Writer } from './writer.ts';

export { discover, statFile } from './discovery.ts';
export { provenanceClassifier, effectiveProvenanceRules, provenanceSignature } from './provenance.ts';
export {
  discoverIndexInputs,
  readInventoryHeader,
  type SkippedFile,
  type SkippedByRule,
} from './selection.ts';
export type { IndexReport } from './report.ts';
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

type ExtractingLanguage = LanguageSpec & { extract: Extractor };
type Found = ReturnType<typeof discoverIndexInputs>;

/** Everything one run of the indexer needs at hand. */
interface Run {
  options: IndexOptions;
  found: Found;
  changes: Changes;
  classify: (path: string) => Provenance;
  signature: string;
  provenanceSignature: string;
  writer: Writer;
  report: IndexReport;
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
  const languages = languageSpecs(registry);

  const discoverStarted = performance.now();
  const provenanceRules = effectiveProvenanceRules(root, registry, options.provenanceRules);
  const found = discoverIndexInputs(root, registry, provenanceRules);
  const discoverySeconds = (performance.now() - discoverStarted) / 1000;

  const classify = provenanceClassifier(provenanceRules);
  const provenanceSignature = provenanceRulesSignature(provenanceRules);
  const signature = options.extractionStamp ?? versionStamp(languages);
  const cache = new ParseCache(root);
  const changes = new Changes({
    root,
    db,
    classify,
    signature,
    provenanceSignature,
    full: options.full === true,
  });
  const { pool, parser } = await createParsers(options, languages, changes.dirty(found.paths), classify);
  const report = startReport({
    root,
    discovered: found.discovered,
    skipped_by_rule: found.skipped_by_rule,
    inventoryChanged: db.getMeta('skipped_signature') !== found.skippedSignature,
    extractorsChanged: changes.extractorsChanged,
    stamp: signature,
    parseWorkers: pool?.workers.length ?? 0,
    truncated: found.truncated,
  });
  const writer = new Writer(db);
  // Everything is linked again, and listing every file's dependents can run out of memory.
  writer.impact.changes.global = changes.full;
  const run: Run = { options, found, changes, classify, signature, provenanceSignature, writer, report };

  const parsingStarted = performance.now();
  const batches = new Batches({
    root,
    db,
    registry,
    paths: found.paths,
    classify,
    changes,
    signature,
    cache,
    pool,
    parser,
    writer,
    report,
    onProgress: options.onProgress,
  });
  try {
    db.transaction(() => removeDeleted(run));
    await batches.run();
  } finally {
    const settled = batches.settled();
    await pool?.close();
    await settled;
    parser?.close();
  }
  db.transaction(() => {
    recordAuxiliary(run);
    if (changes.ownershipChanged) reclassify(run);
    report.failed = withoutLocalPaths(report.failed, root);
    recordRun(run);
  });

  report.stats = writer.stats;
  report.resolutionChanges = writer.impact.changes;
  report.removedSymbols = writer.removedSymbols;
  report.timings.discover = discoverySeconds;
  report.timings.write = batches.writeSeconds;
  report.timings.read_hash_parse = (performance.now() - parsingStarted) / 1000 - batches.writeSeconds;
  report.timings.parse_write = (performance.now() - started) / 1000;
  report.seconds = (performance.now() - started) / 1000;
  return report;
}

function languageSpecs(registry: Registry): ExtractingLanguage[] {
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
  return languages;
}

/** A worker pool for real work, one parser on this thread for a little, neither for none. */
async function createParsers(
  { root, registry, parallel }: IndexOptions,
  languages: ExtractingLanguage[],
  dirtyPaths: readonly string[],
  classify: (path: string) => Provenance,
): Promise<{ pool: ParserPool | null; parser: FileParser | null }> {
  const sourcePaths = dirtyPaths.filter(
    (path) =>
      classify(path) !== 'generated' && !/\.min\.[a-z]+$|[.-](bundle|packed|compiled)\.[a-z]+$/i.test(path),
  );
  const languageIds = [
    ...new Set(
      sourcePaths.map((path) => registry.languageForPath(path)?.id).filter((id): id is string => !!id),
    ),
  ];
  const requested = typeof parallel === 'number' ? parallel : 8;
  if (!Number.isInteger(requested) || requested < 1 || requested > 64)
    throw new Error('workers must be an integer between 1 and 64');
  const dirtyBytes = sourcePaths.reduce((total, path) => total + (statFile(root, path)?.size ?? 0), 0);
  const parallelWork = sourcePaths.length > 1 && (sourcePaths.length >= 32 || dirtyBytes >= 256 * 1024);
  if (parallel && parallelWork) {
    const size = Math.min(requested, 4, Math.max(2, Math.ceil(sourcePaths.length / 8)));
    return { pool: await ParserPool.create(POOL_WORKER_URL, { size, languageIds }), parser: null };
  }
  if (dirtyPaths.length === 0) return { pool: null, parser: null };
  const needed = languages.filter((language) => languageIds.includes(language.id));
  return { pool: null, parser: await FileParser.create(needed) };
}

function removeDeleted({ options, found, changes, writer, report }: Run): void {
  const present = new Set([...found.paths, ...found.auxiliary]);
  for (const path of changes.previous.keys())
    if (!present.has(path)) {
      writer.removeFile(path);
      options.db.db.run('DELETE FROM file_health WHERE path=?', [path]);
      report.changedPaths.push(path);
      report.removed++;
    }
}

/**
 * Non-source files a pack asked for -- schema and configuration. Recorded
 * with no language and never parsed; a framework pass reads them directly.
 */
function recordAuxiliary({ options: { root }, found, changes, classify, writer, report }: Run): void {
  for (const path of found.auxiliary) {
    try {
      const source = readFileSync(join(root, path), 'utf8');
      const hash = fileContentHash(source);
      if (changes.auxiliaryIsCurrent(path, hash)) continue;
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
}

/** Applies changed ownership rules to files that did not change themselves. */
function reclassify({ options: { db }, classify, report }: Run): void {
  const rows = db.db.prepare('SELECT path,provenance FROM files').all() as {
    path: string;
    provenance: string;
  }[];
  for (const row of rows) {
    const provenance = classify(row.path);
    // Preserve content-based generated detection when ownership did not explicitly change it.
    if (row.provenance === 'generated' && provenance !== 'generated') continue;
    if (provenance === row.provenance) continue;
    db.db.run('UPDATE files SET provenance=? WHERE path=?', [provenance, row.path]);
    if (!report.changedPaths.includes(row.path)) report.changedPaths.push(row.path);
  }
}

function recordRun({ options, found, signature, provenanceSignature, report }: Run): void {
  const { db } = options;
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
      flagged_secrets: db.db.prepare("SELECT path FROM file_health WHERE secrets='true' ORDER BY path").all(),
      zero_symbol_files:
        db.db
          .query<{ count: number }, []>(
            "SELECT count(*) count FROM files f WHERE f.lang IS NOT NULL AND NOT EXISTS (SELECT 1 FROM symbols s WHERE s.file_id=f.id AND s.kind != 'file')",
          )
          .get()?.count ?? 0,
    }),
  );
  if (report.changedPaths.length) db.setMeta('clusters_stale', 'true');
}
