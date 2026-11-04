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
  src: string; srcQname: string | null; role: string; confidence: number; meta: string | null;
  hookId: string; hook: string; hookKind: string; framework: string; hookMeta: string | null;
}

const ROLES = ['listens', 'removes'];
const parse = (text: string | null): any => { try { return JSON.parse(text || '{}') ?? {}; } catch { return {}; } };

/** Registrations made directly by any of `ids`, in the order the ids are given, then by site. */
export function registrationsBy(db: GraphDb, ids: readonly string[], options: { limit?: number; minConfidence?: number } = {}): Registrations {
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
  const callback = db.db.prepare('SELECT s.qname, f.path, s.line_start line FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?');
  // A registration edge is certain when the hook name is literal; whether the
  // callback is the right symbol lives on the dispatch edge, hook -> callback.
  // Only a single-site dispatch edge speaks for one registration; once sites
  // merge, its confidence may belong to another, more certain, site.
  const dispatch = db.db.prepare(`SELECT max(e.confidence) c FROM edges e
    JOIN edge_roles r ON r.kind = e.type AND r.role = 'dispatches'
    WHERE e.src = ? AND e.dst = ? AND COALESCE(json_array_length(e.meta, '$.registrations'), 0) <= 1`);
  const all: Registration[] = [];
  for (const id of new Set(ids)) {
    const own: Registration[] = [];
    for (const row of edges.all(...ROLES, id, minConfidence) as unknown as Row[]) {
      const meta = parse(row.meta);
      const base = {
        registeredBy: row.src, registeredByQname: row.srcQname, role: row.role,
        hook: row.hook, hookId: row.hookId, hookKind: row.hookKind, framework: row.framework,
        pattern: parse(row.hookMeta).pattern === true, confidence: row.confidence,
      };
      const records = Array.isArray(meta.registrations) ? meta.registrations : [];
      // An edge without callback evidence still records that the hook was touched.
      if (!records.length) {
        for (const site of (Array.isArray(meta.call_sites) && meta.call_sites.length ? meta.call_sites : [null])) {
          own.push({ ...base, callback: null, callbackId: null, callbackQname: null, callbackPath: null, callbackLine: null, callbackConfidence: null,
            priority: null, resolution: null, external: false, path: site?.path ?? null, line: site?.line ?? null });
        }
        continue;
      }
      for (const record of records) {
        const candidate = typeof record?.target_id === 'string' ? record.target_id : null;
        // Prefer the confidence recorded on the registration itself: the
        // dispatch edge merges every site that wires the same callback, and a
        // removal has none. Indexes built before it was recorded fall back to
        // a single-site dispatch edge; anything else stays unconfirmed.
        const recorded = typeof record?.target_confidence === 'number' ? record.target_confidence : null;
        const callbackConfidence = !candidate ? null : recorded ?? (row.role === 'removes' ? null
          : (dispatch.get(row.hookId, candidate) as { c: number | null } | undefined)?.c ?? null);
        // A lower relation threshold never turns a guessed callback into a resolution.
        const confident = candidate !== null && callbackConfidence !== null && callbackConfidence >= Math.max(0.5, minConfidence);
        const target = confident ? candidate : null;
        const found = target ? callback.get(target) as { qname: string; path: string; line: number } | undefined : undefined;
        own.push({
          ...base,
          callback: typeof record?.callback_name === 'string' ? record.callback_name : found?.qname ?? null,
          callbackId: target, callbackQname: found?.qname ?? null, callbackPath: found?.path ?? null, callbackLine: found?.line ?? null,
          callbackConfidence,
          priority: typeof record?.priority === 'number' ? record.priority : null,
          resolution: candidate && !confident ? 'ambiguous' : typeof record?.resolution === 'string' ? record.resolution : null,
          external: record?.external === true,
          path: record?.site?.path ?? null, line: record?.site?.line ?? null,
        });
      }
    }
    own.sort((a, b) => (a.path ?? '').localeCompare(b.path ?? '') || (a.line ?? 0) - (b.line ?? 0) || a.hook.localeCompare(b.hook));
    all.push(...own);
  }
  return { registrations: all.slice(0, limit), registrationsTotal: all.length, registrationsTruncated: all.length > limit };
}
