import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GraphDb } from '@saguri/core';

/** The edge from `Report::get_instance()` to the constructor of `Report`. */
export const CONSTRUCTS = 'php:constructs';

/**
 * Whether a static method builds the class it is called on: `new static`,
 * `new $class` with the called class in `$class`, or, in a trait, `new self`.
 */
function buildsCalledClass(body: string, inTrait: boolean): boolean {
  if (/\bnew\s+static\b/.test(body) || (inTrait && /\bnew\s+self\b/.test(body))) return true;
  const held = /\$(\w+)\s*=\s*(?:\\?get_called_class\(\s*\)|static::class)/.exec(body)?.[1];
  return !!held && new RegExp(`\\bnew\\s+\\$${held}\\b`).test(body);
}

/**
 * `Report::get_instance()`, where a trait or base class declares the method:
 * the class it builds is only known at the call, so each call gets an edge to
 * the constructor of the class it names.
 */
export function runSingletonPass(db: GraphDb): number {
  const raw = db.db;
  const calls = raw.prepare(`SELECT r.scope_id scope, r.receiver, r.confidence, m.id method, m.line_start, m.line_end, mf.path declared, o.id owner, o.kind ownerKind, f.path, r.line
      FROM refs r JOIN files f ON f.id = r.file_id JOIN symbols m ON m.id = r.resolved_symbol AND m.kind = 'method' JOIN files mf ON mf.id = m.file_id
      JOIN symbols o ON o.qname = substr(m.qname, 1, length(m.qname) - length(m.name) - 2) AND o.kind IN ('class','trait') AND o.file_id = m.file_id
     WHERE r.role = 'call' AND f.lang = 'php' AND r.confidence >= 0.5 AND r.receiver IS NOT NULL AND r.receiver NOT LIKE '%$%' AND json_extract(m.meta, '$.static') = 1
     ORDER BY f.path, r.off`).all() as { scope: number; receiver: string; confidence: number; method: string; line_start: number; line_end: number; declared: string; owner: string; ownerKind: string; path: string; line: number }[];
  const sources = new Map<string, string[]>(), builds = new Map<string, boolean>();
  const linesOf = (path: string) => {
    let lines = sources.get(path);
    if (!lines) { try { lines = readFileSync(join(db.info.root, path), 'utf8').split('\n'); } catch { lines = []; } sources.set(path, lines); }
    return lines;
  };
  const factory = (call: (typeof calls)[number]) => {
    let found = builds.get(call.method);
    if (found === undefined) builds.set(call.method, found = buildsCalledClass(linesOf(call.declared).slice(call.line_start - 1, call.line_end).join('\n'), call.ownerKind === 'trait'));
    return found;
  };
  const caller = raw.prepare(`WITH RECURSIVE up(id, symbol_id, depth) AS (SELECT id, symbol_id, 0 FROM scopes WHERE id = ?
      UNION ALL SELECT s.id, s.symbol_id, up.depth + 1 FROM up JOIN scopes s ON s.id = (SELECT parent_id FROM scopes WHERE id = up.id) WHERE up.symbol_id IS NULL AND up.depth < 32)
    SELECT symbol_id AS id FROM up WHERE symbol_id IS NOT NULL ORDER BY depth LIMIT 1`);
  // The classes of that name that inherit the method from the one declaring it.
  const named = raw.prepare(`SELECT c.id, c.qname FROM symbols c WHERE c.name = ? AND c.kind = 'class' AND EXISTS (
      WITH RECURSIVE up(id, depth) AS (SELECT c.id, 0 UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type IN ('extends','implements') AND e.confidence >= 0.5 WHERE up.depth < 12)
      SELECT 1 FROM up WHERE id = ? AND depth > 0) ORDER BY c.qname`);
  const constructor = raw.prepare(`WITH RECURSIVE up(id, depth) AS (SELECT ?, 0 UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type IN ('extends','implements') AND e.confidence >= 0.5 WHERE up.depth < 12)
    SELECT m.id FROM up JOIN symbols c ON c.id = up.id JOIN symbols m ON m.qname = c.qname || '::__construct' AND m.kind = 'method' ORDER BY up.depth, c.kind != 'trait' LIMIT 1`);
  const insert = raw.prepare(`INSERT INTO edges (src, dst, type, confidence, weight, meta) VALUES (?, ?, '${CONSTRUCTS}', ?, 1, ?)
    ON CONFLICT(src, dst, type) DO UPDATE SET confidence = MAX(confidence, excluded.confidence)`);
  let edges = 0;
  for (const call of calls) {
    if (!factory(call)) continue;
    const written = call.receiver.replace(/^\\+/, '');
    const classes = named.all(written.split('\\').pop()!, call.owner) as { id: string; qname: string }[];
    const cls = classes.length === 1 ? classes[0] : classes.find((item) => item.qname === written);
    const target = cls ? constructor.get(cls.id) as { id: string } | undefined : undefined;
    const from = target ? caller.get(call.scope) as { id: string } | undefined : undefined;
    if (!cls || !target || !from || target.id === from.id) continue;
    insert.run(from.id, target.id, Math.min(0.9, call.confidence), JSON.stringify({ class: cls.qname, call_sites: [{ path: call.path, line: call.line }] }));
    edges++;
  }
  return edges;
}
