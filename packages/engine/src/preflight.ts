import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileContentHash, type GraphDb } from '@saguri/core';
import {
  discoverIndexInputs,
  effectiveProvenanceRules,
  provenanceSignature,
  type IndexReport,
} from '@saguri/indexer';
import { versionStamp } from '../../indexer/src/cache.ts';
import { startReport } from '../../indexer/src/report.ts';
import type { Registry, ProvenanceRule } from '@saguri/registry';

export function ingestionStamp(registry: Registry): { extraction: string; pipeline: string } {
  const languages = registry.packs().flatMap((pack) => pack.languages ?? []);
  const extraction = versionStamp(languages);
  const base = fileURLToPath(new URL('../../../', import.meta.url));
  const paths = ['core', 'indexer', 'resolve', 'query', 'engine', 'flow', 'registry'].flatMap((pkg) =>
    globSync(`packages/${pkg}/src/**/*.{ts,js}`, { cwd: base }),
  );
  const code = paths
    .filter((path) => !/\.test\.[tj]s$/.test(path))
    .sort()
    .map((path) => `${path}:${fileContentHash(readFileSync(join(base, path), 'utf8'))}`);
  // A platform catalog changes resolution output without changing any code here.
  const platforms = registry.platforms().map((platform) => `platform:${platform.id}@${platform.version}`);
  return { extraction, pipeline: fileContentHash([extraction, ...code, ...platforms].join('|')) };
}

/** Called under the index lock on a read-only connection, before any writes. */
export function unchangedIndex(
  db: GraphDb,
  registry: Registry,
  stamp: ReturnType<typeof ingestionStamp>,
  clusters: boolean,
  canonical: boolean,
  provenanceRules: readonly ProvenanceRule[] = [],
): IndexReport | null {
  const start = performance.now();
  if (db.getMeta('provenance_signature') !== provenanceSignature(db.info.root, registry, provenanceRules))
    return null;
  if (
    db.userVersion() !== db.info.schemaVersion ||
    db.getMeta('ingest_complete') !== stamp.pipeline ||
    db.getMeta('stamp') !== stamp.extraction ||
    db.getMeta('resolved_at') === null ||
    (clusters && db.getMeta('clusters_stale') !== 'false')
  )
    return null;
  if (canonical && db.getMeta('storage_format') !== 'canonical') return null;
  const verification = JSON.parse(db.getMeta('verification') ?? '{}');
  if (!Array.isArray(verification.failed) || verification.failed.length) return null;
  const found = discoverIndexInputs(
    db.info.root,
    registry,
    effectiveProvenanceRules(db.info.root, registry, provenanceRules),
  );
  if (found.truncated || db.getMeta('skipped_signature') !== found.skippedSignature) return null;
  if (!sameFiles(db, found)) return null;
  return {
    ...startReport({
      root: db.info.root,
      discovered: found.discovered,
      skipped_by_rule: found.skipped_by_rule,
      inventoryChanged: false,
      extractorsChanged: false,
      stamp: stamp.extraction,
      parseWorkers: 0,
      truncated: false,
    }),
    unchanged: found.paths.length,
    seconds: (performance.now() - start) / 1000,
  };
}

/** Whether the files on disk are exactly the indexed ones, in content and in role. */
function sameFiles(db: GraphDb, found: ReturnType<typeof discoverIndexInputs>): boolean {
  const previous = db.db.prepare('SELECT path, content_hash, lang, provenance FROM files').all() as {
    path: string;
    content_hash: string;
    lang: string | null;
    provenance: string;
  }[];
  const hashes = new Map(previous.map((row) => [row.path, row.content_hash]));
  const present = new Set([...found.paths, ...found.auxiliary]);
  if (present.size !== hashes.size) return false;
  // An unchanged file can still change role: source rows carry a language
  // unless recorded as generated, auxiliary rows never do.
  const auxiliary = new Set(found.auxiliary);
  for (const row of previous)
    if (auxiliary.has(row.path) ? row.lang !== null : row.lang === null && row.provenance !== 'generated')
      return false;
  try {
    return [...present].every(
      (path) => hashes.get(path) === fileContentHash(readFileSync(join(db.info.root, path), 'utf8')),
    );
  } catch {
    return false;
  }
}
