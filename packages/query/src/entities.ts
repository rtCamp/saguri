import { entityHandlers, entityUsers } from './registrations.ts';
import type { GraphDb } from '@saguri/core';
import { type Bounded, clamp, bounded } from './bounded.ts';

export interface EntityHit {
  id: string;
  framework: string;
  kind: string;
  name: string;
  definedBy: string | null;
  /** Compact public facts selected by the framework pack, without manifest bodies. */
  metadata?: Record<string, unknown>;
  path: string | null;
  line: number | null;
  /** What the entity dispatches to. */
  handlers?: ReturnType<typeof entityHandlers>;
  /** Who registers, writes or reads it, on a narrow answer (a few entities). */
  usedBy?: ReturnType<typeof entityUsers>;
}

export function findEntity(
  db: GraphDb,
  query: { name?: string; kind?: string; framework?: string },
  limit?: number,
): Bounded<EntityHit> {
  const n = clamp(limit);
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (query.name) {
    where.push(`(en.name = ? OR en.name LIKE ?)`);
    args.push(query.name, `%${query.name}%`);
  }
  if (query.kind) {
    where.push(`en.kind = ?`);
    args.push(query.kind);
  }
  if (query.framework) {
    where.push(`en.framework = ?`);
    args.push(query.framework);
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const rows = db.db
    .prepare(
      `SELECT en.id, en.framework, en.kind, en.name, en.defined_by AS definedBy,
              COALESCE(json_extract(en.meta,'$.header_path'),json_extract(en.meta,'$.path')) AS path, json_extract(en.meta,'$.line') AS line,
              json_extract(en.meta,'$.public_meta') AS publicMeta
         FROM entities en ${clause}
        ORDER BY en.kind, en.name LIMIT ?`,
    )
    .all(...args, n + 1) as (EntityHit & { publicMeta: string | null })[];

  const total = db.db.prepare(`SELECT count(*) c FROM entities en ${clause}`).get(...args) as { c: number };
  // A narrow answer names its handlers: "what handles this route" is the
  // question an entity lookup is usually asked.
  const narrow = rows.length <= 5;
  return bounded(
    rows.map(({ publicMeta, ...row }) => {
      const hit: EntityHit = publicMeta ? { ...row, metadata: JSON.parse(publicMeta) } : row;
      const handlers = entityHandlers(db, row.id, narrow ? 10 : 2);
      const usedBy = narrow ? entityUsers(db, row.id) : [];
      return { ...hit, ...(handlers.length ? { handlers } : {}), ...(usedBy.length ? { usedBy } : {}) };
    }),
    n,
    total.c,
  );
}

export interface EntityWiring extends EntityHit {
  /** Symbols joined to the entity by a pack edge, either direction. */
  symbols: {
    id: string;
    qname: string;
    path: string;
    line: number;
    edge: string;
    direction: 'in' | 'out';
    confidence: number;
  }[];
}

/**
 * Entities a query names whole -- a token with `-`, `/` or `.` that equals an
 * entity name or is its last path segment -- with every symbol a pack edge
 * joins to them: what registers, renders, binds or handles each one.
 */
export function namedEntityWiring(db: GraphDb, query: string, limit = 4): EntityWiring[] {
  // Drop surrounding punctuation, keeping a leading `@`.
  const trim = (word: string) => word.replace(/^[^\p{L}\p{N}@_]+/u, '').match(/^.*[\p{L}\p{N}_]/u)?.[0] ?? '';
  const tokens = [
    ...new Set(
      query
        .split(/\s+/)
        .map(trim)
        .filter((w) => w.length >= 5 && /[-/]/.test(w)),
    ),
  ];
  if (!tokens.length) return [];
  const find = db.db.prepare(`SELECT id, framework, kind, name, defined_by AS definedBy,
      COALESCE(json_extract(meta,'$.header_path'),json_extract(meta,'$.path')) AS path, json_extract(meta,'$.line') AS line
    FROM entities WHERE (name = ? OR name LIKE ?) AND kind NOT GLOB '*directive*' ORDER BY kind, name LIMIT ?`);
  const linked = db.db
    .prepare(`SELECT s.id, s.qname, f.path, s.line_start line, e.type edge, CASE WHEN e.src = ? THEN 'out' ELSE 'in' END direction, e.confidence
      FROM edges e JOIN symbols s ON s.id = CASE WHEN e.src = ? THEN e.dst ELSE e.src END JOIN files f ON f.id = s.file_id
     WHERE (e.src = ? OR e.dst = ?) AND e.type GLOB '*:*' AND e.confidence >= 0.5
     ORDER BY e.confidence DESC, s.qname LIMIT 12`);
  const out: EntityWiring[] = [];
  for (const token of tokens) {
    for (const row of find.all(token, `%/${token}`, limit) as unknown as EntityHit[]) {
      if (out.some((e) => e.id === row.id)) continue;
      out.push({
        ...row,
        symbols: linked.all(row.id, row.id, row.id, row.id) as unknown as EntityWiring['symbols'],
      });
    }
  }
  return out.slice(0, limit);
}
