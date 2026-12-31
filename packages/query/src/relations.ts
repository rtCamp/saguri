import type { GraphDb } from '@saguri/core';
import { type Bounded, clamp, bounded } from './bounded.ts';

export interface Relation {
  id: string;
  qname: string;
  kind: string;
  path: string;
  line: number;
  type: string;
  confidence: number;
  /**
   * Whose code this is: `first_party`, `third_party`, `platform`, `generated`, `test`.
   *
   * Answered on every relation because "who calls this" means something
   * different four levels into the framework than it does inside your own code,
   * and an agent that cannot tell them apart reads the wrong file confidently.
   */
  provenance: string;
  /**
   * Present only on an edge to an override the call may land in, rather than
   * to the declaration it names: `$this->run()` in a base class, reaching a
   * subclass's `run`. Such an edge carries a lower confidence than a direct one.
   */
  dispatch?: 'override';
  /** Exact locations, so the caller need never open the file. */
  callSites: { path: string; line: number; col: number }[];
}

export interface RelationOptions {
  limit?: number;
  /** Drop edges below this confidence. Defaults to 0.5, which excludes the
   *  ambiguous tier -- an agent asking "who calls this" wants edges it can act on. */
  minConfidence?: number;
  types?: readonly string[];
  /**
   * Restrict the answer to code of these provenances.
   *
   * Nothing is dropped by default: a boundary is a *lens*, and one imposed
   * silently is the kind of truncation this project reports rather than performs.
   * `['first_party']` is what an agent working on a plugin wants; omitting it is
   * what an agent debugging into WordPress wants.
   */
  provenance?: readonly string[];
}

/** Edge kinds a pack declares with the `calls` role: calls in all but form. */
function callLikeKinds(db: GraphDb): string[] {
  return (db.db.prepare("SELECT kind FROM edge_roles WHERE role = 'calls'").all() as { kind: string }[]).map(
    (row) => row.kind,
  );
}

function relations(
  db: GraphDb,
  id: string,
  direction: 'in' | 'out',
  options: RelationOptions,
): Bounded<Relation> {
  const n = clamp(options.limit);
  const minConfidence = options.minConfidence ?? 0.5;
  // Call-like edges a language pack derives (a closure a method defines, a
  // callable it hands on, a virtual dispatch) answer "what does this reach"
  // too; each keeps its own type so the answer can say how.
  const types = options.types ?? [
    'calls',
    'constructs',
    ...callLikeKinds(db),
    ...(direction === 'in' ? ['reads'] : []),
  ];
  const typeList = types.map((t) => `'${t.replace(/'/g, '')}'`).join(',');
  const wanted = options.provenance;
  const provenanceFilter =
    wanted && wanted.length > 0
      ? `AND f.provenance IN (${wanted.map((p) => `'${p.replace(/[^a-z_]/g, '')}'`).join(',')})`
      : '';

  const [self, other] = direction === 'in' ? ['dst', 'src'] : ['src', 'dst'];
  // Naming a symbol adds nothing where the same code also calls it, or registers
  // the hook or route that dispatches to it.
  const notRepeated = `AND (e.type != 'reads'
    OR NOT EXISTS (SELECT 1 FROM edges c WHERE c.src = e.src AND c.dst = e.dst AND c.type != 'reads')
   AND NOT EXISTS (SELECT 1 FROM edges c JOIN entities n ON n.id = c.dst JOIN edges d ON d.src = n.id AND d.dst = e.dst WHERE c.src = e.src))`;
  // Calls into the platform the repository runs on end at a leaf with no symbol
  // row; they answer "what does this call" after this repository's own callees.
  const leafType = `CASE json_extract(e.meta, '$.role') WHEN 'new' THEN 'constructs' ELSE 'calls' END`;
  const leafFrom =
    direction === 'out' && (!wanted || wanted.length === 0 || wanted.includes('platform'))
      ? `FROM edges e WHERE e.src = ? AND e.type = 'platform' AND e.confidence >= ? AND ${leafType} IN (${typeList})`
      : '';
  const leaves = leafFrom
    ? `UNION ALL
       SELECT e.dst AS id, json_extract(e.meta, '$.qname') AS qname, json_extract(e.meta, '$.kind') AS kind,
              '' AS path, 0 AS line, ${leafType} AS type, e.confidence, 'platform' AS provenance, e.meta, e.weight, 1 AS leaf
         ${leafFrom}`
    : '';
  const params = leaves ? [id, minConfidence, id, minConfidence] : [id, minConfidence];
  const rows = db.db
    .prepare(
      `SELECT id, qname, kind, path, line, type, confidence, provenance, meta FROM (
       SELECT s.id, s.qname, s.kind, f.path, s.line_start AS line,
              e.type, e.confidence, f.provenance, e.meta, e.weight, 0 AS leaf
         FROM edges e
         JOIN symbols s ON s.id = e.${other}
         JOIN files f   ON f.id = s.file_id
        WHERE e.${self} = ? AND e.confidence >= ? AND e.type IN (${typeList}) ${provenanceFilter} ${notRepeated}
       ${leaves})
        ORDER BY leaf, type = 'reads', confidence DESC, weight DESC, CASE WHEN leaf = 1 THEN id END
        LIMIT ?`,
    )
    .all(...params, n + 1) as (Omit<Relation, 'callSites'> & { meta: string })[];

  const total = db.db
    .prepare(
      `SELECT count(*) c FROM (
       SELECT e.${other} FROM edges e
         JOIN symbols s ON s.id = e.${other}
         JOIN files f   ON f.id = s.file_id
        WHERE e.${self} = ? AND e.confidence >= ? AND e.type IN (${typeList}) ${provenanceFilter} ${notRepeated}
       ${leafFrom ? `UNION ALL SELECT e.dst ${leafFrom}` : ''})`,
    )
    .get(...params) as { c: number };

  const items = rows.map(({ meta, ...rest }) => {
    const parsed = JSON.parse(meta || '{}');
    return {
      ...rest,
      ...(parsed.dispatch === 'override' ? { dispatch: 'override' as const } : {}),
      callSites: (parsed.call_sites ?? []).slice(0, 5),
    };
  });
  return bounded(items, n, total.c);
}

export const callers = (db: GraphDb, id: string, options: RelationOptions = {}) =>
  relations(db, id, 'in', options);

export const callees = (db: GraphDb, id: string, options: RelationOptions = {}) =>
  relations(db, id, 'out', options);

/** Pack edges with the `calls` role out of a symbol and the symbols defined inside it. */
export function boundaryCalls(
  db: GraphDb,
  id: string,
  limit = 12,
): { from: string; qname: string; path: string; line: number; edge: string }[] {
  return db.db
    .prepare(
      `SELECT o.qname "from", t.qname, tf.path, t.line_start line, e.type edge
      FROM symbols h JOIN symbols o ON o.file_id = h.file_id AND o.line_start >= h.line_start AND o.line_end <= h.line_end
      JOIN edges e ON e.src = o.id AND e.type IN (SELECT kind FROM edge_roles WHERE role = 'calls') AND e.confidence >= 0.5
      JOIN symbols t ON t.id = e.dst JOIN files tf ON tf.id = t.file_id
     WHERE h.id = ? ORDER BY o.line_start, t.qname LIMIT ?`,
    )
    .all(id, limit) as { from: string; qname: string; path: string; line: number; edge: string }[];
}

/**
 * Callers of a platform function or class the index records only as a leaf
 * (`platform:<id>:<qname>`): a framework's own API, such as a core function a
 * plugin calls. Null when the name is no such leaf.
 */
export function platformCallers(
  db: GraphDb,
  name: string,
  options: RelationOptions = {},
): (Bounded<Relation> & { platform: { id: string; qname: string } }) | null {
  const leaf = db.db
    .prepare(
      `SELECT dst id, json_extract(meta, '$.qname') qname FROM edges WHERE type = 'platform' AND (json_extract(meta, '$.qname') = ? OR dst = ?) LIMIT 1`,
    )
    .get(name.replace(/^\\+/, ''), name) as { id: string; qname: string } | undefined;
  if (!leaf) return null;
  const n = clamp(options.limit);
  const rows = db.db
    .prepare(
      `SELECT s.id, s.qname, s.kind, f.path, s.line_start line, 'calls' type, e.confidence, f.provenance, e.meta
      FROM edges e JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
     WHERE e.dst = ? AND e.type = 'platform' AND e.confidence >= ? ${options.provenance?.length ? `AND f.provenance IN (${options.provenance.map(() => '?').join(',')})` : ''}
     ORDER BY f.provenance <> 'first_party', f.path, s.line_start LIMIT ?`,
    )
    .all(leaf.id, options.minConfidence ?? 0.5, ...(options.provenance ?? []), n + 1) as (Relation & {
    meta: string;
  })[];
  const total = (
    db.db.prepare(`SELECT count(*) c FROM edges WHERE dst = ? AND type = 'platform'`).get(leaf.id) as {
      c: number;
    }
  ).c;
  const items = rows.map(({ meta, ...row }) => ({
    ...row,
    callSites: (JSON.parse(meta || '{}').call_sites ?? []) as Relation['callSites'],
  }));
  return { ...bounded(items, n, total), platform: leaf };
}
