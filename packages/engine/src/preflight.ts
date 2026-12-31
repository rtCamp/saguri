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
  if (found.truncated) return null;
  if (db.getMeta('skipped_signature') !== found.skippedSignature) return null;
  const previous = db.db.prepare('SELECT path, content_hash, lang, provenance FROM files').all() as {
    path: string;
    content_hash: string;
    lang: string | null;
    provenance: string;
  }[];
  const hashes = new Map(previous.map((row) => [row.path, row.content_hash]));
  const present = new Set([...found.paths, ...found.auxiliary]);
  if (present.size !== hashes.size) return null;
  // An unchanged file can still change role: source rows carry a language
  // unless recorded as generated, auxiliary rows never do.
  const auxiliary = new Set(found.auxiliary);
  for (const row of previous) {
    if (auxiliary.has(row.path) ? row.lang !== null : row.lang === null && row.provenance !== 'generated')
      return null;
  }
  for (const path of present) {
    try {
      if (hashes.get(path) !== fileContentHash(readFileSync(join(db.info.root, path), 'utf8'))) return null;
    } catch {
      return null;
    }
  }
  return {
    root: db.info.root,
    discovered: found.discovered,
    skipped_by_rule: found.skipped_by_rule,
    inventoryChanged: false,
    parsed: 0,
    unchanged: found.paths.length,
    removed: 0,
    auxiliary: 0,
    generated: [],
    provenance: { first_party: 0, third_party: 0, platform: 0, generated: 0, test: 0 },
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
    seconds: (performance.now() - start) / 1000,
    truncated: false,
    changedPaths: [],
    extractorsChanged: false,
    stamp: stamp.extraction,
    cacheHits: 0,
    parseWorkers: 0,
    added: 0,
    changed: 0,
    flaggedSecrets: [],
    timings: {},
  };
}
