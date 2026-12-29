import type { GraphDb } from '@saguri/core';

/** The function or class a scope is written in, nearest first. */
const OWNER_OF = `WITH RECURSIVE up(id, symbol_id, depth) AS (SELECT id, symbol_id, 0 FROM scopes WHERE id = ?
      UNION ALL SELECT s.id, s.symbol_id, up.depth + 1 FROM up JOIN scopes s ON s.id = (SELECT parent_id FROM scopes WHERE id = up.id) WHERE up.symbol_id IS NULL AND up.depth < 32)
    SELECT symbol_id FROM up WHERE symbol_id IS NOT NULL ORDER BY depth LIMIT 1`;

/** The edge a loader hands over: caller -> each listed class's implementation. */
export const LOADS = 'php:loads';

/** Loader method -> the interface methods it calls on a variable receiver. */
type Loaders = ReadonlyMap<string, { method: string; iface: string }[]>;

/** One listed class reaching a loader, and the call that hands it over. */
interface Handover {
  caller: string;
  listed: string;
  loader: string;
  confidence: number;
  path: string;
  line: number;
}

function ownerReader(db: GraphDb) {
  const owner = db.db.prepare(OWNER_OF);
  return (scope: number | null): string | null =>
    scope === null ? null : ((owner.get(scope) as { symbol_id: string } | undefined)?.symbol_id ?? null);
}

function findLoaders(db: GraphDb): Loaders {
  const ownerOf = ownerReader(db);
  const dispatchRows = db.db
    .prepare(
      `SELECT r.scope_id scope, r.resolved_symbol target, m.name method, i.qname iface
      FROM refs r JOIN symbols m ON m.id = r.resolved_symbol AND m.kind = 'method'
      JOIN symbols i ON i.qname = substr(m.qname, 1, length(m.qname) - length(m.name) - 2) AND i.kind = 'interface'
     WHERE r.role = 'call' AND r.receiver GLOB '$*' AND r.receiver != '$this' AND r.confidence >= 0.5`,
    )
    .all() as { scope: number; target: string; method: string; iface: string }[];
  const loaders = new Map<string, { method: string; iface: string }[]>();
  for (const row of dispatchRows) {
    const loader = ownerOf(row.scope);
    if (!loader) continue;
    const list = loaders.get(loader) ?? [];
    if (!list.some((d) => d.method === row.method && d.iface === row.iface))
      list.push({ method: row.method, iface: row.iface });
    loaders.set(loader, list);
  }
  return loaders;
}

/** Lists passed straight to the loader call. */
function passedLists(db: GraphDb, loaders: Loaders): Handover[] {
  const ownerOf = ownerReader(db);
  const passed = db.db
    .prepare(
      `SELECT r.scope_id scope, r.resolved_symbol listed, c.resolved_symbol loader, c.confidence, f.path, c.line
      FROM refs r JOIN refs c ON c.file_id = r.file_id AND c.off = json_extract(r.meta, '$.via') AND c.role = 'call'
      JOIN files f ON f.id = r.file_id
     WHERE json_extract(r.meta, '$.via') IS NOT NULL AND r.role = 'new' AND r.resolved_symbol IS NOT NULL AND c.resolved_symbol IS NOT NULL AND c.confidence >= 0.5`,
    )
    .all() as {
    scope: number;
    listed: string;
    loader: string;
    confidence: number;
    path: string;
    line: number;
  }[];
  return passed.flatMap(({ scope, ...row }) => {
    const caller = ownerOf(scope);
    return caller && loaders.has(row.loader)
      ? [{ ...row, caller, confidence: Math.min(0.9, row.confidence) }]
      : [];
  });
}

/** Lists a method returns, passed on by a caller that also calls the loader on that line. */
function returnedLists(db: GraphDb, loaders: Loaders): Handover[] {
  const raw = db.db;
  const ownerOf = ownerReader(db);
  const returned = raw
    .prepare(
      `SELECT r.scope_id scope, r.resolved_symbol listed FROM refs r
     WHERE json_extract(r.meta, '$.classList') = 'return' AND r.role = 'new' AND r.resolved_symbol IS NOT NULL`,
    )
    .all() as { scope: number; listed: string }[];
  const callersOf = raw.prepare(
    `SELECT e.src caller, e.confidence FROM edges e WHERE e.dst = ? AND e.type = 'calls' AND e.confidence >= 0.5`,
  );
  // The caller's reference names whichever declaration it was written against
  // (usually the base's); any same-named method the caller calls stands for it.
  const sameLine =
    raw.prepare(`SELECT c.resolved_symbol loader, f.path, c.line FROM refs g JOIN refs c ON c.file_id = g.file_id AND c.line = g.line AND c.role = 'call' AND c.id != g.id
      JOIN files f ON f.id = g.file_id
     WHERE g.role = 'call' AND g.resolved_symbol IN (SELECT e.dst FROM edges e JOIN symbols b ON b.id = e.dst WHERE e.src = ? AND e.type = 'calls' AND b.name = ?)
       AND c.resolved_symbol IS NOT NULL AND c.confidence >= 0.5`);
  const nameOf = raw.prepare('SELECT name FROM symbols WHERE id = ?');
  const found: Handover[] = [];
  for (const row of returned) {
    const method = ownerOf(row.scope);
    if (!method) continue;
    const name = (nameOf.get(method) as { name: string } | undefined)?.name;
    if (!name) continue;
    for (const { caller, confidence } of callersOf.all(method) as { caller: string; confidence: number }[]) {
      for (const site of sameLine.all(caller, name) as { loader: string; path: string; line: number }[]) {
        if (loaders.has(site.loader))
          found.push({ ...site, caller, listed: row.listed, confidence: Math.min(0.9, confidence) });
      }
    }
  }
  return found;
}

/**
 * Class lists handed to a loader.
 *
 * The idiom: a bootstrap lists classes (`$this->load( self::CLASSES )`, or a
 * module's `get_classes()` returning `[ A::class ]`) and a loader constructs
 * each through a variable and calls an interface method on it
 * (`$instance->register_hooks()`). The loader's own edge ends at the interface,
 * which has no body, so every trace from the bootstrap stopped there. Here the
 * caller that hands the list over gets an edge to each listed class's nearest
 * implementation of that interface method: the call the loader makes on its
 * behalf.
 *
 * A list returned from a method reaches the loader through the caller that
 * passes the method's result on (`load( $this->get_classes() )`), at the
 * confidence of the caller's edge to that method -- an override, when the
 * method is a subclass's.
 */
export function runLoaderPass(db: GraphDb): { edges: number; notes: string[] } {
  const raw = db.db;
  const loaders = findLoaders(db);
  if (!loaders.size) return { edges: 0, notes: [] };

  const implementsIface =
    raw.prepare(`WITH RECURSIVE up(id, depth) AS (SELECT ?, 0 UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type IN ('extends','implements') AND e.confidence >= 0.5 WHERE up.depth < 12)
    SELECT 1 FROM up JOIN symbols s ON s.id = up.id WHERE s.qname = ? LIMIT 1`);
  const nearest =
    raw.prepare(`WITH RECURSIVE up(id, depth) AS (SELECT ?, 0 UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type = 'extends' AND e.confidence >= 0.5 WHERE up.depth < 12)
    SELECT m.id FROM up JOIN symbols c ON c.id = up.id JOIN symbols m ON m.qname = c.qname || '::' || ? AND m.kind = 'method' ORDER BY up.depth LIMIT 1`);
  const insert =
    raw.prepare(`INSERT INTO edges (src, dst, type, confidence, weight, meta) VALUES (?, ?, '${LOADS}', ?, 1, ?)
    ON CONFLICT(src, dst, type) DO UPDATE SET confidence = MAX(confidence, excluded.confidence)`);
  let edges = 0;
  for (const { caller, listed, loader, confidence, path, line } of [
    ...passedLists(db, loaders),
    ...returnedLists(db, loaders),
  ])
    for (const { method, iface } of loaders.get(loader)!) {
      if (!implementsIface.get(listed, iface)) continue;
      const target = (nearest.get(listed, method) as { id: string } | undefined)?.id;
      if (!target || target === caller) continue;
      insert.run(
        caller,
        target,
        confidence,
        JSON.stringify({ loader, listed, call_sites: [{ path, line }] }),
      );
      edges++;
    }
  return { edges, notes: [] };
}

/** The edge from a call on an untyped receiver to each method of one family it can reach. */
export const VIRTUAL = 'php:virtual';
/** The edge from a method to a closure it defines and hands on (array_walk, usort, a hook). */
export const CLOSURE = 'php:closure';

/**
 * Calls left ambiguous between methods of one family.
 *
 * `$provider->authenticate()` on an untyped `$provider` resolves to nothing:
 * the candidates are the base declaration and its overrides. When every
 * candidate is the same method name and one candidate's class is an ancestor
 * of all the others' (the base or interface that declares it), the call is a
 * virtual dispatch into that family. Each candidate gets an edge at 0.6: one of
 * them runs. Candidates from unrelated classes stay ambiguous.
 */
export function runVirtualPass(db: GraphDb): number {
  const raw = db.db;
  const rows = raw
    .prepare(
      `SELECT r.scope_id scope, r.meta, f.path, r.line FROM refs r JOIN files f ON f.id = r.file_id
     WHERE r.role = 'call' AND r.receiver GLOB '$*' AND json_extract(r.meta, '$.candidates') IS NOT NULL AND (r.resolved_symbol IS NULL OR r.confidence < 0.5)`,
    )
    .all() as { scope: number; meta: string; path: string; line: number }[];
  if (!rows.length) return 0;
  const owner = raw.prepare(OWNER_OF);
  const method = raw.prepare(
    "SELECT name, substr(qname, 1, length(qname) - length(name) - 2) owner FROM symbols WHERE id = ? AND kind = 'method'",
  );
  const ancestors =
    raw.prepare(`WITH RECURSIVE up(id, depth) AS (SELECT (SELECT id FROM symbols WHERE qname = ? AND kind IN ('class','interface','trait','enum') LIMIT 1), 0
      UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type IN ('extends','implements') AND e.confidence >= 0.5 WHERE up.depth < 12)
    SELECT s.qname FROM up JOIN symbols s ON s.id = up.id`);
  const insert =
    raw.prepare(`INSERT INTO edges (src, dst, type, confidence, weight, meta) VALUES (?, ?, '${VIRTUAL}', 0.6, 1, ?)
    ON CONFLICT(src, dst, type) DO NOTHING`);
  let edges = 0;
  for (const row of rows) {
    const candidates = (JSON.parse(row.meta).candidates ?? []) as string[];
    if (candidates.length < 2 || candidates.length > 12) continue;
    const info = candidates.map((id) => ({
      id,
      ...(method.get(id) as { name: string; owner: string } | undefined),
    }));
    if (info.some((c) => !c.name) || new Set(info.map((c) => c.name)).size !== 1) continue;
    const lineage = new Map(
      info.map((c) => [c.id, new Set((ancestors.all(c.owner!) as { qname: string }[]).map((a) => a.qname))]),
    );
    const root = info.find((c) => info.every((other) => lineage.get(other.id)!.has(c.owner!)));
    if (!root) continue;
    const caller = (owner.get(row.scope) as { symbol_id: string } | undefined)?.symbol_id;
    if (!caller) continue;
    for (const candidate of info) {
      if (candidate.id === caller) continue;
      insert.run(
        caller,
        candidate.id,
        JSON.stringify({ family: root.id, call_sites: [{ path: row.path, line: row.line }] }),
      );
      edges++;
    }
  }
  return edges;
}

/**
 * A closure written inside a method is reached from it: handed to
 * `array_walk`, `usort` or a hook, it runs when that does. Without this edge a
 * trace into a closure's calls stops at the method that wrote it.
 */
export function runClosurePass(db: GraphDb): number {
  const raw = db.db;
  const closures = raw
    .prepare(
      `SELECT c.id, sc.id scope FROM symbols c JOIN scopes sc ON sc.symbol_id = c.id JOIN files f ON f.id = c.file_id
     WHERE c.name = '{closure}' AND f.lang = 'php'`,
    )
    .all() as { id: string; scope: number }[];
  const parentOwner =
    raw.prepare(`WITH RECURSIVE up(id, symbol_id, depth) AS (SELECT parent_id, (SELECT symbol_id FROM scopes WHERE id = (SELECT parent_id FROM scopes WHERE id = ?)), 0 FROM scopes WHERE id = ?
      UNION ALL SELECT s.parent_id, (SELECT symbol_id FROM scopes WHERE id = s.parent_id), up.depth + 1 FROM up JOIN scopes s ON s.id = up.id WHERE up.symbol_id IS NULL AND up.depth < 32)
    SELECT symbol_id FROM up WHERE symbol_id IS NOT NULL ORDER BY depth LIMIT 1`);
  const kindOf = raw.prepare('SELECT kind FROM symbols WHERE id = ?');
  const insert = raw.prepare(
    `INSERT INTO edges (src, dst, type, confidence, weight, meta) VALUES (?, ?, '${CLOSURE}', 0.9, 1, '{}') ON CONFLICT(src, dst, type) DO NOTHING`,
  );
  let edges = 0;
  for (const closure of closures) {
    const owner = (parentOwner.get(closure.scope, closure.scope) as { symbol_id: string } | undefined)
      ?.symbol_id;
    if (!owner || owner === closure.id) continue;
    const kind = (kindOf.get(owner) as { kind: string } | undefined)?.kind;
    if (kind !== 'method' && kind !== 'function') continue;
    insert.run(owner, closure.id);
    edges++;
  }
  return edges;
}

/** The edge from a caller of `Report::get_instance()` to the constructor of `Report`. */
export const CONSTRUCTS = 'php:constructs';

/**
 * `Report::get_instance()`, where a trait or base class declares the method
 * and it runs `new static()`: the class it creates is the one it is called on,
 * so only the call says whose constructor runs. A class name that two such
 * classes share is left out.
 */
export function runSingletonPass(db: GraphDb): number {
  const raw = db.db;
  const calls = raw
    .prepare(
      `WITH creates AS MATERIALIZED (
      SELECT DISTINCT m.id, substr(m.qname, 1, length(m.qname) - length(m.name) - 2) owner FROM refs n
        JOIN symbols m ON m.file_id = n.file_id AND m.kind = 'method' AND n.off BETWEEN m.off_start AND m.off_end WHERE n.role = 'new' AND n.name = 'static')
    SELECT r.scope_id scope, r.receiver, creates.owner, f.path, r.line FROM creates JOIN refs r ON r.resolved_symbol = creates.id JOIN files f ON f.id = r.file_id
     WHERE r.role = 'call' AND r.confidence >= 0.5 AND r.receiver NOT LIKE '%$%'`,
    )
    .all() as { scope: number; receiver: string; owner: string; path: string; line: number }[];
  const caller = raw.prepare(OWNER_OF);
  // The nearest constructor of each class of this name that inherits from `owner`.
  const constructors =
    raw.prepare(`WITH RECURSIVE up(cls, id, depth) AS (SELECT id, id, 0 FROM symbols WHERE name = ? AND kind = 'class'
      UNION SELECT up.cls, e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type IN ('extends','implements') AND e.confidence >= 0.5 WHERE up.depth < 12)
    SELECT m.id, MIN(up.depth) FROM up JOIN symbols c ON c.id = up.id JOIN symbols m ON m.qname = c.qname || '::__construct'
     WHERE up.cls IN (SELECT up.cls FROM up JOIN symbols o ON o.id = up.id WHERE o.qname = ?) GROUP BY up.cls`);
  const insert = raw.prepare(
    `INSERT INTO edges (src, dst, type, confidence, weight, meta) VALUES (?, ?, '${CONSTRUCTS}', 0.86, 1, ?) ON CONFLICT(src, dst, type) DO NOTHING`,
  );
  let edges = 0;
  for (const call of calls) {
    const found = constructors.all(call.receiver.split('\\').pop()!, call.owner) as { id: string }[];
    const from = (caller.get(call.scope) as { symbol_id: string } | undefined)?.symbol_id;
    if (found.length !== 1 || !from) continue;
    insert.run(from, found[0]!.id, JSON.stringify({ call_sites: [{ path: call.path, line: call.line }] }));
    edges++;
  }
  return edges;
}

/** PHP built-ins that call a callable they are handed, by the argument positions that hold it. */
const STRING_CALLABLES: Record<string, number[]> = {
  ob_start: [0],
  call_user_func: [0],
  call_user_func_array: [0],
  forward_static_call: [0],
  forward_static_call_array: [0],
  usort: [1],
  uasort: [1],
  uksort: [1],
  array_map: [0],
  array_filter: [1],
  array_walk: [1],
  array_walk_recursive: [1],
  array_reduce: [1],
  preg_replace_callback: [1],
  iterator_apply: [1],
  register_shutdown_function: [0],
  set_error_handler: [0],
  set_exception_handler: [0],
  spl_autoload_register: [0],
  header_register_callback: [0],
};

/** The edge from a method to a method it hands to a PHP built-in or a function as a callable. */
export const CALLBACK = 'php:callback';

interface Argument {
  kind?: string;
  value?: unknown;
}

/** `ob_start( 'my_callback' )`: the function a string names. */
function functionReader(db: GraphDb) {
  const fn = db.db.prepare(
    "SELECT id, qname FROM symbols WHERE kind = 'function' AND (qname = ? OR name = ?) ORDER BY qname = ? DESC LIMIT 2",
  );
  return (arg: Argument | undefined): string | null => {
    if (arg?.kind !== 'string' || typeof arg.value !== 'string' || !/^\\?[A-Za-z_][\w\\]*$/.test(arg.value))
      return null;
    const name = arg.value.replace(/^\\+/, '');
    const found = fn.all(name, name.split('\\').pop() ?? name, name) as { id: string; qname: string }[];
    // One function by that name, or the one whose qualified name is exactly it.
    return found.length === 1 || found[0]?.qname === name ? found[0]!.id : null;
  };
}

/** `array( $this, 'fix' )`, `[ self::class, 'cmp' ]`: the method a pair names. */
function methodReader(db: GraphDb) {
  const raw = db.db;
  const nearest =
    raw.prepare(`WITH RECURSIVE up(id, depth) AS (SELECT id, 0 FROM symbols WHERE qname = ? AND kind IN ('class','trait','enum')
      UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type = 'extends' AND e.confidence >= 0.5 WHERE up.depth < 12)
    SELECT m.id FROM up JOIN symbols c ON c.id = up.id JOIN symbols m ON m.qname = c.qname || '::' || ? AND m.kind = 'method' ORDER BY up.depth LIMIT 1`);
  const byName = raw.prepare("SELECT qname FROM symbols WHERE name = ? AND kind IN ('class','enum')");
  return (arg: Argument, ownerClass: string | null): string | null => {
    if (arg?.kind !== 'array' || !Array.isArray(arg.value) || arg.value.length !== 2) return null;
    const [receiver, method] = arg.value.map(String) as [string, string];
    if (!/^[A-Za-z_]\w*$/.test(method)) return null;
    const bare = receiver
      .replace(/^&/, '')
      .replace(/::class$/, '')
      .replace(/^['"]|['"]$/g, '')
      .replace(/^\\+/, '');
    let cls: string | null = null;
    if (['$this', 'self', 'static', '__CLASS__'].includes(bare)) cls = ownerClass;
    else if (/^[A-Za-z_][\w\\]*$/.test(bare)) {
      const found = byName.all(bare.split('\\').pop()!) as { qname: string }[];
      cls =
        found.find((c) => c.qname === bare || c.qname.endsWith(`\\${bare}`))?.qname ??
        (found.length === 1 ? found[0]!.qname : null);
    }
    if (!cls) return null;
    return (nearest.get(cls, method) as { id: string } | undefined)?.id ?? null;
  };
}

/**
 * `xml_set_element_handler( $p, array( $this, 'tag_open' ), ... )`,
 * `preg_replace_callback( $re, array( &$this, 'fix' ), $s )`, `usort( $a, [ self::class, 'cmp' ] )`:
 * the callable runs when the function it is handed to does, so the method
 * that hands it on reaches it. Only calls that are not a framework's API
 * (no platform entry): a framework registration is its pack's to read.
 */
export function runCallbackPass(db: GraphDb): number {
  const raw = db.db;
  const builtins = Object.keys(STRING_CALLABLES);
  const rows = raw
    .prepare(
      `SELECT r.scope_id scope, r.name, r.receiver, r.meta, f.path, r.line FROM refs r JOIN files f ON f.id = r.file_id
     WHERE r.role = 'call' AND f.lang = 'php' AND json_extract(r.meta, '$.platform') IS NULL
       AND (r.meta LIKE '%"kind":"array"%' OR (r.receiver IS NULL AND lower(r.name) IN (${builtins.map(() => '?').join(',')})))`,
    )
    .all(...builtins) as {
    scope: number;
    name: string;
    receiver: string | null;
    meta: string;
    path: string;
    line: number;
  }[];
  const functionNamed = functionReader(db);
  const methodNamed = methodReader(db);
  const ownerOf = ownerReader(db);
  const info = raw.prepare('SELECT qname, name FROM symbols WHERE id = ?');
  const insert =
    raw.prepare(`INSERT INTO edges (src, dst, type, confidence, weight, meta) VALUES (?, ?, '${CALLBACK}', 0.9, 1, ?)
    ON CONFLICT(src, dst, type) DO NOTHING`);
  let edges = 0;
  for (const row of rows) {
    const args = (JSON.parse(row.meta).args ?? []) as Argument[];
    const caller = ownerOf(row.scope);
    if (!caller) continue;
    const self = info.get(caller) as { qname: string; name: string } | undefined;
    const ownerClass =
      self && self.qname.endsWith(`::${self.name}`) ? self.qname.slice(0, -self.name.length - 2) : null;
    // A string names a function only at a position the built-in calls.
    const positions = row.receiver === null ? (STRING_CALLABLES[row.name.toLowerCase()] ?? []) : [];
    const targets = [
      ...positions.map((index) => functionNamed(args[index])),
      ...args.map((arg) => methodNamed(arg, ownerClass)),
    ];
    for (const target of targets) {
      if (!target || target === caller) continue;
      insert.run(
        caller,
        target,
        JSON.stringify({ callback: true, call_sites: [{ path: row.path, line: row.line }] }),
      );
      edges++;
    }
  }
  return edges;
}
