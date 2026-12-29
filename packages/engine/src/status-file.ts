import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type GraphDb, withoutLocalPaths } from '@saguri/core';
import { confidenceSplit, status, unresolvedBreakdown } from '@saguri/query';
import type { Registry } from '@saguri/registry';
import type { SnapshotIdentity } from './identity.ts';
import type { PassRun } from './passes.ts';

/** What the last run wrote to `.saguri/status.json`, or null before the first. */
export function readStatusFile(root: string) {
  const path = join(root, '.saguri', 'status.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

export function writeStatus(
  db: GraphDb,
  root: string,
  registry: Registry,
  identity?: SnapshotIdentity,
  extra: Record<string, unknown> = {},
) {
  const old = readStatusFile(root);
  const snapshotIdentity = identity ?? old?.snapshot_identity ?? null;
  const indexedHead = identity ? identity.git_head : (old?.indexed_head ?? null);
  const snapshot = {
    ...status(db),
    skipped_by_rule: JSON.parse(db.getMeta('skipped_by_rule') ?? '{"files":0,"by_pattern":{}}'),
    indexed_head: indexedHead,
    source_sha: snapshotIdentity?.source_sha ?? null,
    clean: snapshotIdentity?.clean ?? null,
    snapshot_identity: snapshotIdentity,
    checked_at: Date.now(),
    references: confidenceSplit(db),
    unresolved: unresolvedBreakdown(db, registry.vocabularyByLanguage()),
    stamp: db.getMeta('stamp'),
    clusters_stale: db.getMeta('clusters_stale') === 'true',
    flows_truncated: db.getMeta('flows_truncated') === 'true',
    flows_truncation: JSON.parse(db.getMeta('flows_truncation') ?? 'null'),
    verification: JSON.parse(db.getMeta('verification') ?? '{}'),
    diagnostics: old?.diagnostics ?? [],
    freshness: 'snapshot at last index; use --verify to inspect disk changes',
    ...extra,
  };
  const directory = join(root, '.saguri');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'status.json');
  // Stored relative: `sgr status` fills in the project root it was asked about.
  const stored = {
    ...snapshot,
    root: '.',
    snapshot_identity: snapshotIdentity && { ...snapshotIdentity, repo_root: '.' },
  };
  writeFileSync(`${path}.tmp`, JSON.stringify(stored));
  renameSync(`${path}.tmp`, path);
  return snapshot;
}

/** What the passes could not resolve. A pass that did not run again keeps what it said last time. */
export function collectDiagnostics(root: string, previous: any, passes: readonly PassRun[]) {
  const replayed = new Set(passes.map((pass) => pass.id));
  const retained = (Array.isArray(previous?.diagnostics) ? previous.diagnostics : []).filter(
    (diagnostic: { pass_id?: string }) => diagnostic.pass_id && !replayed.has(diagnostic.pass_id),
  );
  const fresh = passes.flatMap((pass) =>
    Array.isArray(pass.notes) && pass.notes.length
      ? [
          {
            pass_id: pass.id,
            notes: pass.notes,
            ...(Array.isArray(pass.diagnostics) ? { details: pass.diagnostics } : {}),
          },
        ]
      : [],
  );
  return withoutLocalPaths(
    [...retained, ...fresh].sort((a, b) => a.pass_id.localeCompare(b.pass_id)),
    root,
  );
}
