import type { GraphDb } from '@saguri/core';

/**
 * Methods in descendant classes (through `extends` and `implements`, any
 * depth) that redeclare `id`'s method: its overrides and, for an interface or
 * abstract method, its implementations. Nearest first.
 */
export function overridesOf(
  db: GraphDb,
  id: string,
  limit = 50,
): { id: string; qname: string; path: string; line: number; depth: number }[] {
  return db.db
    .prepare(
      `WITH RECURSIVE m AS (SELECT name, substr(qname, 1, length(qname) - length(name) - 2) AS owner FROM symbols WHERE id = ? AND kind = 'method'),
      down(id, depth) AS (
        SELECT c.id, 0 FROM symbols c JOIN m ON c.qname = m.owner AND c.kind IN ('class','trait','interface','enum')
        UNION SELECT e.src, down.depth + 1 FROM down JOIN edges e ON e.dst = down.id AND e.type IN ('extends','implements') AND e.confidence >= 0.5 WHERE down.depth < 12)
    SELECT o.id, o.qname, f.path, o.line_start line, MIN(down.depth) depth FROM down JOIN symbols c ON c.id = down.id JOIN m
      JOIN symbols o ON o.qname = c.qname || '::' || m.name AND o.kind = 'method' JOIN files f ON f.id = o.file_id
     WHERE down.depth > 0 AND o.id != ? GROUP BY o.id ORDER BY depth, o.qname LIMIT ?`,
    )
    .all(id, id, limit) as { id: string; qname: string; path: string; line: number; depth: number }[];
}

export interface Subclass {
  id: string;
  qname: string;
  path: string;
  line: number;
  extends: string;
  depth: number;
  methods: { id: string; qname: string; path: string; line: number }[];
}

interface Declaration {
  id: string;
  qname: string;
  name: string;
  path: string;
  line: number;
}

const qnameOf = (db: GraphDb, id: string) =>
  (db.db.prepare('SELECT qname FROM symbols WHERE id = ?').get(id) as { qname: string } | undefined)?.qname;

function methodsOf(db: GraphDb, qname: string): Declaration[] {
  return db.db
    .prepare(
      `SELECT s.id, s.qname, s.name, f.path, s.line_start line FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE (substr(s.qname, 1, ?) = ? OR substr(s.qname, 1, ?) = ?) AND s.kind IN ('method','constructor') ORDER BY s.line_start`,
    )
    .all(qname.length + 2, qname + '::', qname.length + 1, qname + '.') as unknown as Declaration[];
}

/** Direct subclasses: resolved edges, or references by name to an unindexed base. */
function directSubclasses(db: GraphDb, id: string | undefined, name: string): { id: string | null }[] {
  const raw = db.db;
  return (
    id
      ? raw
          .prepare(
            `SELECT DISTINCT e.src id FROM edges e JOIN symbols s ON s.id = e.src WHERE e.dst = ? AND e.type IN ('extends','implements') AND e.confidence >= 0.5`,
          )
          .all(id)
      : raw
          .prepare(
            `SELECT DISTINCT (SELECT c.id FROM symbols c WHERE c.file_id = r.file_id AND c.kind IN ('class','interface','trait','enum') AND c.line_start <= r.line AND c.line_end >= r.line ORDER BY c.line_end - c.line_start LIMIT 1) id
         FROM refs r WHERE r.role IN ('extends','implements') AND r.name = ?`,
          )
          .all(name)
  ) as { id: string | null }[];
}

/**
 * Classes that extend or implement a class, directly or through others, each
 * with the methods it declares that the base chain also has (its overrides).
 *
 * The base need not be indexed: `class Separator extends WP_Customize_Control`
 * or a mixin from an installed framework is still an `extends` reference, and
 * asking which code subclasses a platform class is the usual reason to ask.
 * Then the base's members are unknown, so every method the subclass declares
 * is listed.
 */
export function subclassesOf(
  db: GraphDb,
  base: { id?: string; name: string },
  maxDepth = 3,
  limit = 50,
): Subclass[] {
  const raw = db.db;
  const short = base.name.replace(/^.*[\\.:]/, '');
  const known = new Set(base.id ? methodsOf(db, qnameOf(db, base.id) ?? '').map((m) => m.name) : []);
  const out: Subclass[] = [];
  const seen = new Set<string>(base.id ? [base.id] : []);
  let frontier: { id: string | undefined; name: string; inherited: Set<string> }[] = [
    { id: base.id, name: short, inherited: known },
  ];
  for (let depth = 1; depth <= maxDepth && frontier.length && out.length < limit; depth++) {
    const next: typeof frontier = [];
    for (const parent of frontier)
      for (const row of directSubclasses(db, parent.id, parent.name)) {
        if (!row.id || seen.has(row.id)) continue;
        seen.add(row.id);
        const sub = raw
          .prepare(
            'SELECT s.id, s.qname, s.name, f.path, s.line_start line FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?',
          )
          .get(row.id) as unknown as Declaration | undefined;
        if (!sub) continue;
        const members = methodsOf(db, sub.qname);
        // An unindexed base's members are unknown: every declared method may override one.
        const methods = (base.id || depth > 1 ? members.filter((m) => parent.inherited.has(m.name)) : members)
          .slice(0, 12)
          .map(({ name: _name, ...m }) => m);
        out.push({
          id: sub.id,
          qname: sub.qname,
          path: sub.path,
          line: sub.line,
          extends: (parent.id && qnameOf(db, parent.id)) ?? parent.name,
          depth,
          methods,
        });
        next.push({
          id: sub.id,
          name: sub.name,
          inherited: new Set([...parent.inherited, ...members.map((m) => m.name)]),
        });
      }
    frontier = next;
  }
  return out.slice(0, limit);
}
