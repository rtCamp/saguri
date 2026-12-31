import type { GraphDb } from '@saguri/core';

/**
 * What a symbol registers: hook plus callback.
 *
 * A registration is an edge from the registering symbol to a hook entity whose
 * kind a pack mapped to the `listens` or `removes` role. It is not a call, so
 * callee and trace queries, which follow calls and control edges, never see it,
 * and a method whose whole job is wiring callbacks looked empty. This reads the
 * same edges `resolveHook` reads, from the other end, and works purely from the
 * roles in `edge_roles`.
 */
export interface Registration {
  /** The symbol whose body makes the registration. */
  registeredBy: string;
  registeredByQname: string | null;
  /** Edge role: `listens` adds a callback, `removes` takes one off. */
  role: string;
  hook: string;
  hookId: string;
  hookKind: string;
  framework: string;
  pattern: boolean;
  callback: string | null;
  /**
   * The resolved callback symbol, or null when it did not resolve or resolved
   * only below the confidence floor (then `resolution` is `ambiguous`).
   */
  callbackId: string | null;
  callbackQname: string | null;
  callbackPath: string | null;
  callbackLine: number | null;
  /** Confidence of the hook-to-callback dispatch edge, null without a target. */
  callbackConfidence: number | null;
  priority: number | null;
  resolution: string | null;
  external: boolean;
  confidence: number;
  /** The registration call site. */
  path: string | null;
  line: number | null;
}

export interface Registrations {
  registrations: Registration[];
  registrationsTotal: number;
  registrationsTruncated: boolean;
}

interface Row {
  src: string;
  srcQname: string | null;
  role: string;
  confidence: number;
  meta: string | null;
  hookId: string;
  hook: string;
  hookKind: string;
  framework: string;
  hookMeta: string | null;
}

// `fires` too: the hooks a function fires are what it hands control to.
const ROLES = ['listens', 'removes', 'fires'];
const parse = (text: string | null): any => {
  try {
    return JSON.parse(text || '{}') ?? {};
  } catch {
    return {};
  }
};

const NO_CALLBACK = {
  callback: null,
  callbackId: null,
  callbackQname: null,
  callbackPath: null,
  callbackLine: null,
  callbackConfidence: null,
  priority: null,
  resolution: null,
  external: false,
};

/** Reads the callback a registration names, and how sure the index is of it. */
function callbackReader(db: GraphDb, minConfidence: number) {
  const symbol = db.db.prepare(
    'SELECT s.qname, f.path, s.line_start line FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?',
  );
  // A registration edge is certain when the hook name is literal; whether the
  // callback is the right symbol lives on the dispatch edge, hook -> callback.
  // Only a single-site dispatch edge speaks for one registration; once sites
  // merge, its confidence may belong to another, more certain, site.
  const dispatch = db.db.prepare(`SELECT max(e.confidence) c FROM edges e
    JOIN edge_roles r ON r.kind = e.type AND r.role = 'dispatches'
    WHERE e.src = ? AND e.dst = ? AND COALESCE(json_array_length(e.meta, '$.registrations'), 0) <= 1`);
  return (row: Row, record: any): Pick<Registration, keyof typeof NO_CALLBACK> => {
    const candidate = typeof record?.target_id === 'string' ? record.target_id : null;
    // Prefer the confidence recorded on the registration itself: the
    // dispatch edge merges every site that wires the same callback, and a
    // removal has none. Indexes built before it was recorded fall back to
    // a single-site dispatch edge; anything else stays unconfirmed.
    const recorded = typeof record?.target_confidence === 'number' ? record.target_confidence : null;
    const callbackConfidence = !candidate
      ? null
      : (recorded ??
        (row.role === 'removes'
          ? null
          : ((dispatch.get(row.hookId, candidate) as { c: number | null } | undefined)?.c ?? null)));
    // A lower relation threshold never turns a guessed callback into a resolution.
    const confident =
      candidate !== null && callbackConfidence !== null && callbackConfidence >= Math.max(0.5, minConfidence);
    const target = confident ? candidate : null;
    const found = target
      ? (symbol.get(target) as { qname: string; path: string; line: number } | undefined)
      : undefined;
    return {
      callback: typeof record?.callback_name === 'string' ? record.callback_name : (found?.qname ?? null),
      callbackId: target,
      callbackQname: found?.qname ?? null,
      callbackPath: found?.path ?? null,
      callbackLine: found?.line ?? null,
      callbackConfidence,
      priority: typeof record?.priority === 'number' ? record.priority : null,
      resolution:
        candidate && !confident
          ? 'ambiguous'
          : typeof record?.resolution === 'string'
            ? record.resolution
            : null,
      external: record?.external === true,
    };
  };
}

/** Registrations made directly by any of `ids`, in the order the ids are given, then by site. */
export function registrationsBy(
  db: GraphDb,
  ids: readonly string[],
  options: { limit?: number; minConfidence?: number } = {},
): Registrations {
  const limit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 25)));
  // The same floor every relation query uses: below it a target is a guess.
  const minConfidence = options.minConfidence ?? 0.5;
  const edges = db.db.prepare(`SELECT e.src, s.qname srcQname, r.role, e.confidence, e.meta,
      n.id hookId, n.name hook, n.kind hookKind, n.framework, n.meta hookMeta
    FROM edges e
    JOIN edge_roles r ON r.kind = e.type AND r.role IN (${ROLES.map(() => '?').join(',')})
    JOIN entities n ON n.id = e.dst
    LEFT JOIN symbols s ON s.id = e.src
    WHERE e.src = ? AND e.confidence >= ?
    ORDER BY r.role, n.name, e.type`);
  const readCallback = callbackReader(db, minConfidence);
  const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
  const all: Registration[] = [];
  for (const id of new Set(ids)) {
    const own: Registration[] = [];
    for (const row of edges.all(...ROLES, id, minConfidence) as unknown as Row[]) {
      const meta = parse(row.meta);
      const base = {
        registeredBy: row.src,
        registeredByQname: row.srcQname,
        role: row.role,
        hook: row.hook,
        hookId: row.hookId,
        hookKind: row.hookKind,
        framework: row.framework,
        pattern: parse(row.hookMeta).pattern === true,
        confidence: row.confidence,
      };
      for (const record of list(meta.registrations))
        own.push({
          ...base,
          ...readCallback(row, record),
          path: record?.site?.path ?? null,
          line: record?.site?.line ?? null,
        });
      if (list(meta.registrations).length) continue;
      // An edge without callback evidence still records that the hook was touched.
      const sites = list(meta.call_sites);
      for (const site of sites.length ? sites : [null])
        own.push({ ...base, ...NO_CALLBACK, path: site?.path ?? null, line: site?.line ?? null });
    }
    own.sort(
      (a, b) =>
        (a.path ?? '').localeCompare(b.path ?? '') ||
        (a.line ?? 0) - (b.line ?? 0) ||
        a.hook.localeCompare(b.hook),
    );
    all.push(...own);
  }
  return {
    registrations: all.slice(0, limit),
    registrationsTotal: all.length,
    registrationsTruncated: all.length > limit,
  };
}

/** One way a symbol is reached without a call: a hook, route or shortcode dispatching to it. */
export interface DispatchedBy {
  /** The entity that dispatches: a hook name, a REST route, a shortcode tag. */
  entity: string;
  entityId: string;
  entityKind: string;
  framework: string;
  /** The symbol whose body registers the entity's callback, when known. */
  registeredBy: string | null;
  registeredByQname: string | null;
  path: string | null;
  line: number | null;
  confidence: number;
  /** The registration names a base-class method this symbol overrides. */
  dispatch?: 'override';
}

/**
 * The registering symbol: the listens edge written at the same call site, or
 * for an entity a pack registers (a route, a shortcode), the registering edge.
 */
function registrarReader(db: GraphDb) {
  const atSite = db.db
    .prepare(`SELECT e.src, s.qname FROM edges e JOIN json_each(e.meta, '$.call_sites') c LEFT JOIN symbols s ON s.id = e.src
     WHERE e.dst = ? AND e.type IN (SELECT kind FROM edge_roles WHERE role = 'listens')
       AND json_extract(c.value, '$.path') = ? AND json_extract(c.value, '$.off') = ? LIMIT 1`);
  const registrar = db.db
    .prepare(`SELECT e.src, s.qname, json_extract(e.meta, '$.path') path, json_extract(e.meta, '$.line') line
      FROM edges e JOIN symbols s ON s.id = e.src WHERE e.dst = ? AND e.type GLOB '*:registers' ORDER BY s.qname LIMIT 1`);
  type Registrar = { src: string; qname: string | null; path?: string | null; line?: number | null };
  return (entity: string, site: { path: string; off: number } | null): Registrar | undefined =>
    ((site && atSite.get(entity, site.path, site.off)) ?? registrar.get(entity)) as Registrar | undefined;
}

/**
 * Hooks, routes and shortcodes that dispatch to any of `ids`, with the symbol
 * that registered each. "Who calls this" for a callback is answered by its
 * registration: no call site names it.
 */
export function dispatchedBy(
  db: GraphDb,
  ids: readonly string[],
  options: { limit?: number; minConfidence?: number } = {},
): DispatchedBy[] {
  const limit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 25)));
  const minConfidence = options.minConfidence ?? 0.5;
  const dispatches = db.db
    .prepare(`SELECT n.id entityId, n.name entity, n.kind entityKind, n.framework, e.confidence, e.meta
      FROM edges e JOIN entities n ON n.id = e.src
     WHERE e.dst = ? AND e.confidence >= ? AND (e.type IN (SELECT kind FROM edge_roles WHERE role = 'dispatches') OR e.type GLOB '*:dispatches')
     ORDER BY n.kind, n.name`);
  const registrarOf = registrarReader(db);
  const out: DispatchedBy[] = [];
  const seen = new Set<string>();
  for (const id of new Set(ids)) {
    for (const row of dispatches.all(id, minConfidence) as {
      entityId: string;
      entity: string;
      entityKind: string;
      framework: string;
      confidence: number;
      meta: string | null;
    }[]) {
      const meta = parse(row.meta);
      const records: any[] =
        Array.isArray(meta.registrations) && meta.registrations.length ? meta.registrations : [null];
      for (const record of records) {
        if (record && record.target_id && record.target_id !== id) continue;
        const site = record?.site ?? null;
        const by = registrarOf(row.entityId, site);
        const item: DispatchedBy = {
          entity: row.entity,
          entityId: row.entityId,
          entityKind: row.entityKind,
          framework: row.framework,
          registeredBy: by?.src ?? null,
          registeredByQname: by?.qname ?? null,
          path: site?.path ?? by?.path ?? null,
          line: site?.line ?? by?.line ?? null,
          confidence: record?.target_confidence ?? row.confidence,
          ...(record?.dispatch === 'override' || meta.dispatch === 'override'
            ? { dispatch: 'override' as const }
            : {}),
        };
        const key = `${item.entityId}|${item.registeredBy}|${item.path}:${item.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
    }
  }
  return out.slice(0, limit);
}

/** What an entity dispatches to: a hook's callbacks, a route's handlers, a shortcode's renderer. */
export function entityHandlers(
  db: GraphDb,
  entityId: string,
  limit = 10,
): {
  id: string;
  qname: string;
  path: string;
  line: number;
  confidence: number;
  role: string | null;
  dispatch?: 'override';
}[] {
  const rows = db.db
    .prepare(
      `SELECT s.id, s.qname, f.path, s.line_start line, e.confidence, e.meta FROM edges e JOIN symbols s ON s.id = e.dst JOIN files f ON f.id = s.file_id
     WHERE e.src = ? AND e.confidence >= 0.5 AND (e.type IN (SELECT kind FROM edge_roles WHERE role = 'dispatches') OR e.type GLOB '*:dispatches')
     ORDER BY e.confidence DESC, s.qname LIMIT ?`,
    )
    .all(entityId, limit) as {
    id: string;
    qname: string;
    path: string;
    line: number;
    confidence: number;
    meta: string | null;
  }[];
  return rows.map(({ meta, ...row }) => {
    const data = parse(meta);
    return {
      ...row,
      role: typeof data.role === 'string' ? data.role : null,
      ...(data.dispatch === 'override' ? { dispatch: 'override' as const } : {}),
    };
  });
}

/**
 * Calls in a symbol's body that resolved to nothing in the index: a method
 * from a trait in an uninstalled package, a call on an untyped variable.
 * Listed by name, so "what does this call" does not read as "nothing" when the
 * answer is "these, which this index cannot see". Platform functions with a
 * known catalogue entry are left out; trace shows those as leaves.
 */
export function unresolvedCalls(db: GraphDb, id: string, limit = 15): { call: string; line: number }[] {
  const rows = db.db
    .prepare(
      `WITH RECURSIVE inner(id) AS (SELECT id FROM scopes WHERE symbol_id = ? UNION SELECT s.id FROM scopes s JOIN inner ON s.parent_id = inner.id)
    SELECT r.name, r.receiver, MIN(r.line) line, MAX(r.resolved_symbol IS NOT NULL) guessed FROM refs r JOIN inner ON inner.id = r.scope_id
     WHERE r.role IN ('call','new') AND (r.resolved_symbol IS NULL OR r.confidence < 0.5) AND json_extract(r.meta, '$.platform') IS NULL
     GROUP BY r.name, r.receiver ORDER BY line LIMIT ?`,
    )
    .all(id, limit) as { name: string; receiver: string | null; line: number; guessed: number }[];
  // A target resolved only below the floor is a guess between candidates:
  // listed as a call the index cannot pin down, not as an edge.
  return rows.map((row) => ({
    call: `${row.receiver ? `${row.receiver}${/^\$|\)$/.test(row.receiver) ? '->' : '::'}${row.name}()` : `${row.name}()`}${row.guessed ? ' (ambiguous)' : ''}`,
    line: row.line,
  }));
}

/** Symbols that register, write or read an entity: an option's writers, a command's registering method. */
export function entityUsers(
  db: GraphDb,
  entityId: string,
  limit = 8,
): { id: string; qname: string; path: string; line: number; edge: string }[] {
  return db.db
    .prepare(
      `SELECT s.id, s.qname, f.path, s.line_start line, e.type edge FROM edges e JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id
     WHERE e.dst = ? AND e.confidence >= 0.5 AND e.type GLOB '*:*' ORDER BY e.type, s.qname LIMIT ?`,
    )
    .all(entityId, limit) as { id: string; qname: string; path: string; line: number; edge: string }[];
}
