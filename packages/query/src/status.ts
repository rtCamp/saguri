import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GraphDb } from '@saguri/core';

export interface Status {
  root: string;
  indexedAt: number | null;
  resolvedAt: number | null;
  files: number;
  symbols: number;
  edges: number;
  entities: number;
  unresolvedRefs: number;
  /** Files whose content hash no longer matches what was indexed. */
  stale: boolean;
}

export function status(db: GraphDb): Status {
  const one = (sql: string) => db.db.query<{ c: number }, []>(sql).get()?.c ?? 0;
  const path = join(dirname(db.info.path), 'status.json');
  const snapshot =
    db.getMeta('indexed_at') === '0' && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  const indexedAt = snapshot?.indexedAt?.toString() ?? db.getMeta('indexed_at');
  const resolvedAt = snapshot?.resolvedAt?.toString() ?? db.getMeta('resolved_at');
  return {
    root: db.info.root,
    indexedAt: indexedAt ? Number(indexedAt) : null,
    resolvedAt: resolvedAt ? Number(resolvedAt) : null,
    files: one(`SELECT count(*) c FROM files`),
    symbols: one(`SELECT count(*) c FROM symbols`),
    edges: one(`SELECT count(*) c FROM edges`),
    entities: one(`SELECT count(*) c FROM entities`),
    unresolvedRefs: one(`SELECT count(*) c FROM refs WHERE resolved_symbol IS NULL`),
    stale: resolvedAt === null || (indexedAt !== null && Number(resolvedAt) < Number(indexedAt)),
  };
}
