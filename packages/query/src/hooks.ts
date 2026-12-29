import type { GraphDb } from '@saguri/core';
import { clamp } from './bounded.ts';

export interface HookRegistration {
  callback: unknown;
  callback_name: string;
  target_id: string | null;
  priority: number;
  resolution: string;
  external: boolean;
  site: { path: string; line: number; col?: number; off?: number };
  scope_pair?: { kind: 'lexical_add_remove'; removal_site: HookRegistration['site'] };
}

export interface HookHandler {
  id: string | null;
  qname: string;
  path: string | null;
  line: number | null;
  priority: number;
  confidence: number;
  external?: boolean;
  resolution?: string;
  callback?: unknown;
  registration?: HookRegistration['site'];
  scopePair?: HookRegistration['scope_pair'];
}

export interface HookInfo {
  name: string;
  kind: string;
  framework: string;
  pattern: boolean;
  firedBy: { qname: string; path: string; line: number }[];
  handlers: HookHandler[];
  removals: HookRegistration[];
  handlersTotal: number;
  firedByTotal: number;
  truncated: boolean;
}

interface HookEntity {
  id: string;
  kind: string;
  framework: string;
  name: string;
  meta: string;
}

const count = (db: GraphDb, sql: string, id: string) => (db.db.prepare(sql).get(id) as { c: number }).c;

/** Handlers whose callback resolved to a symbol. */
function resolvedHandlers(db: GraphDb, hook: string, limit: number): { items: HookHandler[]; total: number } {
  const handlers = db.db
    .prepare(
      `SELECT s.id,s.qname,f.path,s.line_start AS line,
      COALESCE(json_extract(r.value,'$.priority'),json_extract(e.meta,'$.priority'),10) AS priority,e.confidence,e.meta,r.value AS registrationMeta
    FROM edges e JOIN symbols s ON s.id=e.dst JOIN files f ON f.id=s.file_id
    LEFT JOIN json_each(e.meta,'$.registrations') r
    WHERE e.src=? AND e.type IN (SELECT kind FROM edge_roles WHERE role='dispatches')
    ORDER BY priority,s.qname LIMIT ?`,
    )
    .all(hook, limit) as (HookHandler & { meta: string; registrationMeta: string | null })[];
  const total = count(
    db,
    `SELECT count(*) c FROM edges e JOIN symbols s ON s.id=e.dst
      LEFT JOIN json_each(e.meta,'$.registrations') r
      WHERE e.src=? AND e.type IN (SELECT kind FROM edge_roles WHERE role='dispatches')`,
    hook,
  );
  // The method whose body makes each registration: the listens edge written at that site.
  const registrar = db.db
    .prepare(`SELECT s.qname FROM edges e JOIN json_each(e.meta, '$.call_sites') c JOIN symbols s ON s.id = e.src
     WHERE e.dst = ? AND e.type IN (SELECT kind FROM edge_roles WHERE role = 'listens') AND json_extract(c.value, '$.path') = ? AND json_extract(c.value, '$.off') = ? LIMIT 1`);
  const items = handlers.map(({ meta, registrationMeta, ...handler }): HookHandler => {
    const data = JSON.parse(meta || '{}'),
      registration = registrationMeta ? JSON.parse(registrationMeta) : null;
    const site = registration?.site ?? data.call_sites?.[0];
    const by = site
      ? (registrar.get(hook, site.path, site.off) as { qname: string } | undefined)?.qname
      : undefined;
    return {
      ...handler,
      external: false,
      resolution: 'local',
      callback: registration?.callback,
      registration: site ? { ...site, ...(by ? { by } : {}) } : site,
      scopePair: registration?.scope_pair,
    };
  });
  return { items, total };
}

/** Registrations whose callback resolved to nothing, and the sites that take a callback off. */
function unresolvedRegistrations(
  db: GraphDb,
  hook: string,
): { handlers: HookHandler[]; removals: HookRegistration[] } {
  const registrations = db.db
    .prepare(
      `SELECT e.type,e.confidence,e.meta FROM edges e
    WHERE e.dst=? AND e.type IN (SELECT kind FROM edge_roles WHERE role IN ('listens','removes'))
    ORDER BY e.src,e.type`,
    )
    .all(hook) as { type: string; confidence: number; meta: string }[];
  const removalKinds = new Set(
    (db.db.prepare("SELECT kind FROM edge_roles WHERE role='removes'").all() as { kind: string }[]).map(
      (row) => row.kind,
    ),
  );
  const handlers: HookHandler[] = [];
  const removals: HookRegistration[] = [];
  for (const row of registrations)
    for (const registration of (JSON.parse(row.meta || '{}').registrations ?? []) as HookRegistration[]) {
      if (removalKinds.has(row.type)) {
        removals.push(registration);
        continue;
      }
      if (registration.target_id) continue;
      handlers.push({
        id: null,
        qname: registration.callback_name,
        path: null,
        line: null,
        priority: registration.priority,
        confidence: row.confidence,
        external: registration.external,
        resolution: registration.resolution,
        callback: registration.callback,
        registration: registration.site,
        scopePair: registration.scope_pair,
      });
    }
  return { handlers, removals };
}

/** Where the hook is fired from. */
function firings(db: GraphDb, hook: string, limit: number): { items: HookInfo['firedBy']; total: number } {
  const items = db.db
    .prepare(
      `SELECT s.qname,f.path,COALESCE(json_extract(e.meta,'$.call_sites[0].line'),json_extract(e.meta,'$.line')) AS line
    FROM edges e JOIN symbols s ON s.id=e.src JOIN files f ON f.id=s.file_id
    WHERE e.dst=? AND e.type IN (SELECT kind FROM edge_roles WHERE role='fires')
    ORDER BY s.qname LIMIT ?`,
    )
    .all(hook, limit) as { qname: string; path: string; line: number }[];
  const total = count(
    db,
    `SELECT count(*) c FROM edges e JOIN symbols s ON s.id=e.src
      WHERE e.dst=? AND e.type IN (SELECT kind FROM edge_roles WHERE role='fires')`,
    hook,
  );
  return { items, total };
}

function describeHook(db: GraphDb, entity: HookEntity, n: number): HookInfo {
  const resolved = resolvedHandlers(db, entity.id, n + 1);
  const unresolved = unresolvedRegistrations(db, entity.id);
  const firedBy = firings(db, entity.id, n + 1);
  const handlers = [...resolved.items, ...unresolved.handlers].sort(
    (a, b) => a.priority - b.priority || a.qname.localeCompare(b.qname),
  );
  const handlersTotal = resolved.total + unresolved.handlers.length;
  return {
    name: entity.name,
    kind: entity.kind,
    framework: entity.framework,
    pattern: JSON.parse(entity.meta || '{}').pattern === true,
    firedBy: firedBy.items.slice(0, n),
    handlers: handlers.slice(0, n),
    removals: unresolved.removals.slice(0, n),
    handlersTotal,
    firedByTotal: firedBy.total,
    truncated: handlersTotal > n || firedBy.total > n || unresolved.removals.length > n,
  };
}

/** Resolved handlers and unresolved callback evidence, with separate registration sites. */
export function resolveHook(db: GraphDb, name: string, limit?: number): HookInfo[] {
  const n = clamp(limit);
  // A name a pattern covers (`rest_prepare_post` for `rest_prepare_*`) also
  // answers with that pattern: its handlers run for this name too. A pack may
  // list other names an entity is asked for by in `meta.aliases`.
  const entities = db.db
    .prepare(
      `SELECT id, kind, framework, name, meta FROM entities WHERE name = ? OR name = ? || '*'
      OR (json_extract(meta, '$.pattern') = 1 AND instr(name, '*') > 0 AND ? GLOB name)
      OR EXISTS (SELECT 1 FROM json_each(entities.meta, '$.aliases') a WHERE a.value = ?)
      ORDER BY name <> ?, instr(name, '*') > 0, name LIMIT 50`,
    )
    .all(name, name, name, name, name) as unknown as HookEntity[];
  return entities.map((entity) => describeHook(db, entity, n));
}

/**
 * Registrations whose hook name a framework pass could not read statically,
 * e.g. a variable or a constant with no single string value. Counted so that an
 * empty hook lookup can say how many registrations it could not have matched.
 * Only calls the pass marked as `listens`: a computed name at a firing or
 * removal site cannot hide a handler.
 */
export function unresolvedHookRegistrations(
  db: GraphDb,
  limit = 3,
): { total: number; sites: { path: string; line: number }[] } {
  const where = `json_extract(r.meta,'$.dynamic_hook.unresolved') = 1 AND json_extract(r.meta,'$.dynamic_hook.role') = 'listens'`;
  const total = (db.db.prepare(`SELECT count(*) c FROM refs r WHERE ${where}`).get() as { c: number }).c;
  const sites = total
    ? (db.db
        .prepare(
          `SELECT f.path,r.line FROM refs r JOIN files f ON f.id=r.file_id WHERE ${where} ORDER BY f.path,r.line LIMIT ?`,
        )
        .all(Math.max(0, limit)) as { path: string; line: number }[])
    : [];
  return { total, sites };
}
