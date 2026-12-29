import type { GraphDb } from '@saguri/core';

export type Arg =
  | { kind: 'string'; value: string; constant?: string; confidence?: number }
  | { kind: 'int'; value: number }
  | { kind: 'array'; value: string[] }
  | { kind: 'closure'; line: number }
  | { kind: 'pattern'; prefix: string; segments?: string[]; raw: string }
  | { kind: 'expr'; value: string }
  | { kind: 'const'; target: string; raw: string; late?: boolean; parent?: boolean; fallback?: string };

export interface CallbackTarget {
  id: string;
  confidence: number;
}

/** Where a callback was registered: the file, and the symbol the call is written in. */
interface CallbackSite {
  file_id: number;
  owner: string | null;
  owner_qname: string | null;
}

/**
 * Resolve a hook callback to a symbol.
 *
 * WordPress callbacks come in four shapes, so looking at the callback's bare
 * name is not enough: `[$this, 'method']` receivers and closures need their own
 * handling.
 */
export function resolveCallback(arg: Arg, row: CallbackSite, raw: GraphDb['db']): CallbackTarget | null {
  if (arg.kind === 'closure') {
    // The closure symbol declared at that line in this file.
    const found = raw
      .prepare(`SELECT id FROM symbols WHERE file_id = ? AND line_start = ? AND name = '{closure}' LIMIT 1`)
      .get(row.file_id, arg.line) as { id: string } | null;
    return found ? { id: found.id, confidence: 1.0 } : null;
  }
  if (arg.kind === 'string') return resolveNamed(arg.value, row, raw);
  if (arg.kind === 'array' && arg.value.length === 2 && arg.value.every((part) => typeof part === 'string'))
    return resolvePair(arg.value as [string, string], row, raw);
  return null;
}

/** `'Class::method'` or `'function_name'`. */
function resolveNamed(name: string, row: CallbackSite, raw: GraphDb['db']): CallbackTarget | null {
  if (!name.includes('::')) {
    const exact = symbolNamed(name, raw);
    return exact ? { id: exact, confidence: 0.9 } : anyNamed(name, raw, 0.8, 0.35);
  }
  const hit = symbolNamed(name, raw) ?? symbolInFile(name, row.file_id, raw);
  if (hit) return { id: hit, confidence: 0.9 };
  const split = name.lastIndexOf('::');
  const inherited = inheritedMethod(name.slice(0, split).replace(/^\\+/, ''), name.slice(split + 2), raw);
  return inherited ? { id: inherited, confidence: 0.8 } : null;
}

/** `[ $this, 'method' ]`, `[ 'ClassName', 'method' ]` or `[ $obj, 'method' ]`. */
function resolvePair(
  [written, method]: [string, string],
  row: CallbackSite,
  raw: GraphDb['db'],
): CallbackTarget | null {
  const receiver = SELF_RECEIVERS.has(written.toLowerCase()) ? 'self' : written;
  if (receiver === '$this' || receiver === 'self') {
    const cls = enclosingClass(row, raw);
    const own = cls ? ownMethod(cls, method, raw) : null;
    if (own) return own;
  }
  const bare = receiver.replace(/^\$/, '');
  const hit = symbolNamed(`${bare}::${method}`, raw);
  if (hit) return { id: hit, confidence: 0.85 };
  const inherited = inheritedMethod(bare, method, raw);
  return inherited ? { id: inherited, confidence: 0.8 } : anyNamed(method, raw, 0.6, 0.3);
}

/** The handler `[ $this, 'method' ]` means when it is written inside `cls`. */
function ownMethod(cls: string, method: string, raw: GraphDb['db']): CallbackTarget | null {
  const hit = symbolNamed(`${cls}::${method}`, raw);
  if (hit) return { id: hit, confidence: 0.95 };
  // A controller usually inherits the handler from its base class.
  const inherited = inheritedMethod(cls, method, raw);
  if (inherited) return { id: inherited, confidence: 0.9 };
  // Registered in a trait: `$this` is whichever class uses it. One
  // handler shared by every such class is the handler.
  const found = new Set(
    traitUsers(cls, raw).map(
      (user) => symbolNamed(`${user}::${method}`, raw) ?? inheritedMethod(user, method, raw),
    ),
  );
  const [only] = found;
  return found.size === 1 && only ? { id: only, confidence: 0.85 } : null;
}

function symbolNamed(qname: string, raw: GraphDb['db']): string | null {
  const row = raw.prepare(`SELECT id FROM symbols WHERE qname = ? ORDER BY id LIMIT 1`).get(qname);
  return (row as { id: string } | undefined)?.id ?? null;
}

function symbolInFile(qname: string, fileId: number, raw: GraphDb['db']): string | null {
  const row = raw
    .prepare(`SELECT id FROM symbols WHERE file_id = ? AND qname = ? LIMIT 1`)
    .get(fileId, qname);
  return (row as { id: string } | undefined)?.id ?? null;
}

/** A function or method found by its bare name alone, scored by whether that name is the only one. */
function anyNamed(name: string, raw: GraphDb['db'], only: number, oneOfMany: number): CallbackTarget | null {
  const loose = raw
    .prepare(
      `SELECT id, count(*) OVER () AS n FROM symbols WHERE name = ? AND kind IN ('function','method') ORDER BY id LIMIT 1`,
    )
    .get(name) as { id: string; n: number } | undefined;
  return loose ? { id: loose.id, confidence: loose.n === 1 ? only : oneOfMany } : null;
}

/**
 * The declaration of `method` that `cls` inherits, in PHP's order: the traits
 * the class uses (nested traits after them), then its parent class, and so on
 * up. Interfaces declare no bodies and are skipped.
 */
function inheritedMethod(cls: string, method: string, raw: GraphDb['db']): string | null {
  const bases =
    raw.prepare(`SELECT DISTINCT r.role, p.qname, p.kind FROM symbols c JOIN scopes sc ON sc.symbol_id = c.id
    JOIN refs r ON r.scope_id = sc.id AND r.role IN ('extends', 'implements') JOIN symbols p ON p.id = r.resolved_symbol
    WHERE c.qname = ? AND c.kind IN ('class', 'trait', 'enum') ORDER BY p.qname`);
  const find = raw.prepare(`SELECT id FROM symbols WHERE qname = ? AND kind = 'method' ORDER BY id LIMIT 1`);
  const traitsOf = (owner: string, seen: Set<string>): string[] => {
    const out: string[] = [];
    for (const row of bases.all(owner) as { role: string; qname: string; kind: string }[]) {
      if (row.kind !== 'trait' || seen.has(row.qname)) continue;
      seen.add(row.qname);
      out.push(row.qname, ...traitsOf(row.qname, seen));
    }
    return out;
  };
  const visited = new Set<string>([cls]);
  let current: string | undefined = cls;
  for (let depth = 0; depth < 16 && current; depth++) {
    // The class's own declaration was already tried by the caller.
    for (const owner of depth === 0 ? traitsOf(current, visited) : [current, ...traitsOf(current, visited)]) {
      const hit = find.get(`${owner}::${method}`) as { id: string } | undefined;
      if (hit) return hit.id;
    }
    const parent: { qname: string } | undefined = (
      bases.all(current) as { role: string; qname: string; kind: string }[]
    ).find((row) => row.role === 'extends' && row.kind !== 'interface');
    current = parent && !visited.has(parent.qname) ? parent.qname : undefined;
    if (current) visited.add(current);
  }
  return null;
}

/** The classes that use a trait, directly or through another trait; empty for a class. */
function traitUsers(trait: string, raw: GraphDb['db']): string[] {
  const users =
    raw.prepare(`SELECT DISTINCT c.qname, c.kind FROM symbols p JOIN refs r ON r.resolved_symbol = p.id AND r.role = 'implements'
    JOIN scopes sc ON sc.id = r.scope_id JOIN symbols c ON c.id = sc.symbol_id
    WHERE p.qname = ? AND p.kind = 'trait' AND c.kind IN ('class', 'trait', 'enum') ORDER BY c.qname`);
  const out: string[] = [];
  const pending = [trait];
  const seen = new Set(pending);
  while (pending.length) {
    for (const row of users.all(pending.pop()!) as { qname: string; kind: string }[]) {
      if (seen.has(row.qname)) continue;
      seen.add(row.qname);
      if (row.kind === 'trait') pending.push(row.qname);
      else out.push(row.qname);
    }
  }
  return out;
}

/** Receivers that name the class the call is written in. */
const SELF_RECEIVERS = new Set([
  'self',
  'static',
  '__class__',
  'self::class',
  'static::class',
  'get_class($this)',
  'get_class( $this )',
]);

/**
 * The class a registration is written in. A method's qname names it; a
 * closure or arrow function inside a method (the usual `rest_api_init`
 * callback) is found by walking up its scopes to the class that holds it.
 */
function enclosingClass(row: CallbackSite, raw: GraphDb['db']): string | null {
  if (row.owner_qname?.includes('::')) return row.owner_qname.split('::')[0]!;
  if (!row.owner) return null;
  const found = raw
    .prepare(
      `WITH RECURSIVE up(id, depth) AS (
      SELECT parent_id, 0 FROM scopes WHERE symbol_id = ?
      UNION ALL SELECT s.parent_id, u.depth + 1 FROM up u JOIN scopes s ON s.id = u.id WHERE s.parent_id IS NOT NULL AND u.depth < 64
    ) SELECT sym.qname, sym.kind FROM up u JOIN scopes sc ON sc.id = u.id JOIN symbols sym ON sym.id = sc.symbol_id
      WHERE sym.kind IN ('class', 'trait', 'enum', 'method', 'function', 'file')
        AND NOT (sym.kind = 'function' AND json_extract(sym.meta, '$.anonymous') = 1)
      ORDER BY u.depth LIMIT 1`,
    )
    .get(row.owner) as { qname: string; kind: string } | undefined;
  if (!found) return null;
  if (found.kind === 'method') return found.qname.split('::')[0]!;
  return found.kind === 'class' || found.kind === 'trait' || found.kind === 'enum' ? found.qname : null;
}
