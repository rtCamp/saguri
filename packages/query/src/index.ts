import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { trace, shortestPath } from './traversal.ts';
export { trace, shortestPath } from './traversal.ts';
export type { TraceCap, TraceDiagnostics, TraceResult, TraceNode } from './traversal.ts';
export { sourceExcerpt, sourceOutline, type SourceOutline } from './source.ts';
export { registrationsBy, type Registration, type Registrations } from './registrations.ts';
import type { GraphDb } from '@saguri/core';

/**
 * Retrieval.
 *
 * Shaped around what an agent is actually trying to do, not around graph
 * primitives. Every result is bounded and says so when it was cut short: an
 * agent that does not know its answer is partial re-queries or reasons wrongly.
 * Prototype truncates in three places and reports it in one.
 *
 * Call sites and small function bodies are returned inline wherever they are
 * known, because the dominant token cost is round trips, not response size.
 */

type Raw = GraphDb['db'];

export interface Bounded<T> {
  items: T[];
  truncated: boolean;
  total: number;
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 200;

function clamp(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)));
}

function bounded<T>(rows: T[], limit: number, total: number): Bounded<T> {
  return { items: rows.slice(0, limit), truncated: total > limit, total };
}

// ---------------------------------------------------------------- freshness

export interface Status {
  root: string | null;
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
  const path=join(dirname(db.info.path),'status.json');
  const snapshot=db.getMeta('indexed_at')==='0' && existsSync(path)?JSON.parse(readFileSync(path,'utf8')):null;
  const indexedAt = snapshot?.indexedAt?.toString() ?? db.getMeta('indexed_at');
  const resolvedAt = snapshot?.resolvedAt?.toString() ?? db.getMeta('resolved_at');
  return {
    root: db.getMeta('root') ?? db.info.root,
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

// ------------------------------------------------------------------- search

export function reindexSearch(db: GraphDb, changedPaths?: readonly string[], removedSymbols: readonly string[] = []): number {
  const raw = db.db;
  db.transaction(() => {
  if (changedPaths) {
    raw.exec('CREATE TEMP TABLE IF NOT EXISTS _search_files(id INTEGER PRIMARY KEY); DELETE FROM _search_files; CREATE TEMP TABLE IF NOT EXISTS _search_symbols(id TEXT PRIMARY KEY); DELETE FROM _search_symbols');
    const file = raw.prepare('INSERT OR IGNORE INTO _search_files SELECT id FROM files WHERE path=?');
    for (const path of changedPaths) file.run(path);
    raw.exec('INSERT OR IGNORE INTO _search_symbols SELECT id FROM symbols WHERE file_id IN(SELECT id FROM _search_files)');
    const removed = raw.prepare('INSERT OR IGNORE INTO _search_symbols VALUES(?)');
    for (const id of removedSymbols) removed.run(id);
    raw.exec('DELETE FROM symbol_fts WHERE symbol_id IN(SELECT id FROM _search_symbols)');
  } else raw.exec(`DELETE FROM symbol_fts`);
  raw.exec(`
    INSERT INTO symbol_fts (symbol_id, name, qname, path, doc, source)
    SELECT s.id, s.name, replace(s.qname, '\\', ' '), f.path,
           s.summary || ' ' || COALESCE(s.doc, ''), COALESCE(s.signature, '')
      FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE s.kind != 'file' ${changedPaths ? 'AND s.file_id IN(SELECT id FROM _search_files)' : ''}
  `);
  if (changedPaths) raw.exec('DROP TABLE _search_files; DROP TABLE _search_symbols');
  });
  return raw.query<{ c: number }, []>(`SELECT count(*) c FROM symbol_fts`).get()?.c ?? 0;
}

export interface SearchHit {
  id: string;
  name: string;
  qname: string;
  kind: string;
  path: string;
  line: number;
  signature: string | null;
  doc: string | null;
  summary: string;
  docFields: string;
  docDrift: number;
  provenance: string;
}

/**
 * Lexical search over names, qualified names, paths, docs and signatures.
 *
 * Terms are ANDed, unlike prototype's pure OR, whose precision degrades as a query
 * gets longer -- exactly backwards for agent queries, which are wordy. Falls
 * back to OR only when AND finds nothing, so a long query still returns
 * something rather than an empty list.
 */
export function search(db: GraphDb, query: string, limit?: number, options: {preferFirstParty?:boolean} = {}): Bounded<SearchHit> {
  const n = clamp(limit);
  const words = query.match(/[\p{L}\p{N}_$]+/gu) ?? [];
  // A brief is asked in prose; "how", "are", "from" as prefix terms match half the
  // tree. Dropped only when something else is left to search for.
  const content = options.preferFirstParty ? words.filter((word) => !STOPWORDS.has(word.toLowerCase())) : words;
  const terms = content.length ? content : words;
  if (terms.length === 0) return { items: [], truncated: false, total: 0 };
  // A brief reranks a wider BM25 pool by what the symbol is called (below).
  const pool = options.preferFirstParty ? Math.max(n + 1, 64) : n + 1;

  const run = (joiner: string): SearchHit[] => {
    const expr = terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(` ${joiner} `);
    try {
      return db.db
        .prepare(
          `SELECT s.id, s.name, s.qname, s.kind, f.path, f.provenance, s.line_start AS line,
                  s.signature, s.doc, s.summary
             FROM symbol_fts x
             JOIN symbols s ON s.id = x.symbol_id
             JOIN files f   ON f.id = s.file_id
            WHERE symbol_fts MATCH ?
            ORDER BY ${options.preferFirstParty ? `${OWNERSHIP_TIER},` : ''} bm25(symbol_fts, 10.0, 8.0, 1.0, 2.0, 3.0)
            LIMIT ?`,
        )
        .all(expr, pool) as SearchHit[];
    } catch {
      return [];
    }
  };

  let rows = run('AND');
  // A test that repeats every word of the question satisfies AND alone; a brief
  // weighs both pools so the code it is about can still win.
  if (options.preferFirstParty) rows = rankForBrief([...new Map([...rows, ...run('OR')].map((row) => [row.id, row])).values()], terms).slice(0, n + 1);
  else if (rows.length === 0) rows = run('OR');

  // A prose query can name several functions. BM25 over their documentation
  // can otherwise rank callers above the functions explicitly requested.
  const names = [...new Set(terms.filter((term) => terms.length === 1 || term.includes('_') || /[a-z][A-Z]/.test(term)))].slice(0, 64);
  if (names.length) {
    const placeholders = names.map(() => '?').join(',');
    const exact = db.db.prepare(`SELECT s.id, s.name, s.qname, s.kind, f.path, f.provenance, s.line_start AS line,
      s.signature, s.doc, s.summary FROM symbols s JOIN files f ON f.id=s.file_id
      WHERE s.kind != 'file' AND (s.name IN (${placeholders}) OR s.qname IN (${placeholders}))
      ORDER BY s.id LIMIT ?`).all(...names, ...names, n + 1) as SearchHit[];
    exact.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
    rows = [...new Map([...exact, ...rows].map((row) => [row.id, row])).values()].slice(0, n + 1);
  }

  // Exact-name matches first: an agent searching a symbol usually knows it.
  const lowered = query.toLowerCase();
  rows.sort((a, b) => Number(b.name.toLowerCase() === lowered) - Number(a.name.toLowerCase() === lowered));

  return bounded(rows, n, rows.length);
}

const STOPWORDS = new Set(['a','an','and','are','as','at','be','by','can','do','does','for','from','how','i','in','is','it','of','on','or','the','this','that','to','what','when','where','which','who','why','with']);

/** Own code first, then its tests, then everything that is not this repository's. */
const OWNERSHIP_TIER = "CASE f.provenance WHEN 'first_party' THEN 0 WHEN 'test' THEN 1 ELSE 2 END";
const tier = (provenance: string) => provenance === 'first_party' ? 0 : provenance === 'test' ? 1 : 2;

/** `FeaturesSettingsPage`, `is_feature_enabled`, `Util::x` -> lowercase words. */
function nameWords(name: string): string[] {
  return name.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** `features` matches `feature`, `enabled` matches `enable`; short words must be exact. */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short) && long.length - short.length <= 3;
}

/**
 * Rerank a brief's BM25 pool by what each symbol is called.
 *
 * BM25 over documentation rewards repetition: three helpers whose docs all say
 * "enabled" and "disabled" outrank the one class named after the question. A
 * prose question names the thing it is about, so the score is how many distinct
 * query words the symbol's own name carries, then its owning class, then its
 * author-written summary; a class or interface named by the question is the
 * entry point to the rest. Namespaces are ignored -- every symbol in a theme sits
 * under one called `Theme`. Ownership still comes first, BM25 order breaks ties.
 */
function rankForBrief(rows: SearchHit[], terms: readonly string[]): SearchHit[] {
  const wanted = [...new Set(terms.map((term) => term.toLowerCase()))];
  if (wanted.length < 2) return rows;
  const covered = (words: readonly string[]) => wanted.filter((term) => words.some((word) => sameWord(term, word))).length;
  const scored = rows.map((row, order) => {
    const segments = row.qname.split(/::|\\|\.|#|->/).filter(Boolean);
    const own = covered(nameWords(row.name));
    const owner = segments.length > 1 && /::|\.|#|->/.test(row.qname) ? covered(nameWords(segments.at(-2)!)) : 0;
    const summary = covered(nameWords(`${row.summary ?? ''}`));
    const type = own > 0 && ['class', 'interface', 'trait', 'enum'].includes(row.kind) ? 1 : 0;
    return { row, order, score: own * 3 + owner + summary + type };
  });
  scored.sort((a, b) => tier(a.row.provenance) - tier(b.row.provenance) || b.score - a.score || a.order - b.order);
  return scored.map((item) => item.row);
}

// ------------------------------------------------------------------- symbol

export interface SymbolDetail {
  id: string;
  name: string;
  qname: string;
  kind: string;
  lang: string;
  path: string;
  lineStart: number;
  lineEnd: number;
  signature: string | null;
  doc: string | null;
  summary: string;
  docFields: string;
  docDrift: number;
  provenance: string;
  /** Present for small declarations, saving a file read entirely. */
  inlineSource: string | null;
  callerCount: number;
  calleeCount: number;
}

export function getSymbol(db: GraphDb, id: string): SymbolDetail | null {
  const row = db.db
    .prepare(
      `SELECT s.id, s.name, s.qname, s.kind, s.lang, f.path, f.provenance,
              s.line_start AS lineStart, s.line_end AS lineEnd,
              s.signature, s.doc, s.summary, s.doc_fields AS docFields, s.doc_drift AS docDrift, s.inline_source AS inlineSource,
              (SELECT count(*) FROM edges e WHERE e.dst = s.id AND e.type IN ('calls','constructs')) AS callerCount,
              (SELECT count(*) FROM edges e WHERE e.src = s.id AND e.type IN ('calls','constructs')) AS calleeCount
         FROM symbols s JOIN files f ON f.id = s.file_id
        WHERE s.id = ?`,
    )
    .get(id) as SymbolDetail | null;
  return row ?? null;
}

/** Resolve a user-supplied name or id to a symbol id. */
export function lookup(db: GraphDb, nameOrId: string): string | null {
  if (/^#[\da-f]{6,}$/i.test(nameOrId)) nameOrId = nameOrId.slice(1);
  const direct = db.db.prepare(`SELECT id FROM symbols WHERE id = ?`).get(nameOrId) as { id: string } | null;
  if (direct) return direct.id;
  const short = db.db.prepare("SELECT id FROM symbols WHERE substr(id,1,?)=? ORDER BY id LIMIT 2").all(nameOrId.length, nameOrId) as {id:string}[];
  if (nameOrId.length >= 6 && short.length === 1) return short[0]!.id;
  // A bare name is often ambiguous; prefer the declaration an agent means --
  // a function or class over a same-named variable, source over tests.
  const preferred = `ORDER BY CASE WHEN s.kind IN ('variable','constant','property','parameter','field') THEN 1 ELSE 0 END,
    CASE WHEN f.path GLOB '*test*' OR f.path GLOB '*spec*' OR f.path GLOB '*fixture*' THEN 1 ELSE 0 END, s.id LIMIT 1`;
  const byQname = db.db.prepare(`SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.qname = ? ${preferred}`).get(nameOrId) as { id: string } | null;
  if (byQname) return byQname.id;
  const byName = db.db
    .prepare(`SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.name = ? AND s.kind != 'file' ${preferred}`)
    .get(nameOrId) as { id: string } | null;
  return byName?.id ?? null;
}

// ------------------------------------------------------------- relationships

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

function relations(db: GraphDb, id: string, direction: 'in' | 'out', options: RelationOptions): Bounded<Relation> {
  const n = clamp(options.limit);
  const minConfidence = options.minConfidence ?? 0.5;
  const types = options.types ?? ['calls', 'constructs'];
  const typeList = types.map((t) => `'${t.replace(/'/g, "")}'`).join(',');
  const wanted = options.provenance;
  const provenanceFilter = wanted && wanted.length > 0
    ? `AND f.provenance IN (${wanted.map((p) => `'${p.replace(/[^a-z_]/g, '')}'`).join(',')})`
    : '';

  const [self, other] = direction === 'in' ? ['dst', 'src'] : ['src', 'dst'];
  // Calls into the platform the repository runs on end at a leaf with no symbol
  // row; they answer "what does this call" after this repository's own callees.
  const leafType = `CASE json_extract(e.meta, '$.role') WHEN 'new' THEN 'constructs' ELSE 'calls' END`;
  const leafFrom = direction === 'out' && (!wanted || wanted.length === 0 || wanted.includes('platform'))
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
        WHERE e.${self} = ? AND e.confidence >= ? AND e.type IN (${typeList}) ${provenanceFilter}
       ${leaves})
        ORDER BY leaf, confidence DESC, weight DESC, CASE WHEN leaf = 1 THEN id END
        LIMIT ?`,
    )
    .all(...params, n + 1) as (Omit<Relation, 'callSites'> & { meta: string })[];

  const total = db.db
    .prepare(
      `SELECT count(*) c FROM (
       SELECT e.${other} FROM edges e
         JOIN symbols s ON s.id = e.${other}
         JOIN files f   ON f.id = s.file_id
        WHERE e.${self} = ? AND e.confidence >= ? AND e.type IN (${typeList}) ${provenanceFilter}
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

// -------------------------------------------------------------------- hooks

export interface HookRegistration {
  callback: unknown;
  callback_name: string;
  target_id: string | null;
  priority: number;
  resolution: string;
  external: boolean;
  site: {path:string;line:number;col?:number;off?:number};
  scope_pair?: {kind:'lexical_add_remove';removal_site:HookRegistration['site']};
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

/** Resolved handlers and unresolved callback evidence, with separate registration sites. */
export function resolveHook(db: GraphDb, name: string, limit?: number): HookInfo[] {
  const n = clamp(limit);
  const entities = db.db.prepare(`SELECT id, kind, framework, name, meta FROM entities WHERE name = ? OR name = ? || '*'`)
    .all(name, name) as { id: string; kind: string; framework: string; name: string; meta: string }[];
  return entities.map((entity) => {
    const handlers = db.db.prepare(`SELECT s.id,s.qname,f.path,s.line_start AS line,
        COALESCE(json_extract(r.value,'$.priority'),json_extract(e.meta,'$.priority'),10) AS priority,e.confidence,e.meta,r.value AS registrationMeta
      FROM edges e JOIN symbols s ON s.id=e.dst JOIN files f ON f.id=s.file_id
      LEFT JOIN json_each(e.meta,'$.registrations') r
      WHERE e.src=? AND e.type IN (SELECT kind FROM edge_roles WHERE role='dispatches')
      ORDER BY priority,s.qname LIMIT ?`).all(entity.id,n+1) as (HookHandler & {meta:string;registrationMeta:string|null})[];
    const resolvedTotal = (db.db.prepare(`SELECT count(*) c FROM edges e JOIN symbols s ON s.id=e.dst
      LEFT JOIN json_each(e.meta,'$.registrations') r
      WHERE e.src=? AND e.type IN (SELECT kind FROM edge_roles WHERE role='dispatches')`).get(entity.id) as {c:number}).c;
    const result: HookHandler[] = handlers.map(({meta,registrationMeta,...handler}) => {
      const data = JSON.parse(meta || '{}'), registration = registrationMeta ? JSON.parse(registrationMeta) : null;
      return {...handler,external:false,resolution:'local',callback:registration?.callback,registration:registration?.site ?? data.call_sites?.[0],scopePair:registration?.scope_pair};
    });
    const registrations = db.db.prepare(`SELECT e.type,e.confidence,e.meta FROM edges e
      WHERE e.dst=? AND e.type IN (SELECT kind FROM edge_roles WHERE role IN ('listens','removes'))
      ORDER BY e.src,e.type`).all(entity.id) as {type:string;confidence:number;meta:string}[];
    const removalKinds = new Set((db.db.prepare("SELECT kind FROM edge_roles WHERE role='removes'").all() as {kind:string}[]).map((row)=>row.kind));
    const removals: HookRegistration[] = [];
    let unresolvedTotal = 0;
    for (const row of registrations) for (const registration of (JSON.parse(row.meta || '{}').registrations ?? []) as HookRegistration[]) {
      if (removalKinds.has(row.type)) { removals.push(registration); continue; }
      if (registration.target_id) continue;
      unresolvedTotal++;
      result.push({id:null,qname:registration.callback_name,path:null,line:null,priority:registration.priority,confidence:row.confidence,
        external:registration.external,resolution:registration.resolution,callback:registration.callback,registration:registration.site,scopePair:registration.scope_pair});
    }
    result.sort((a,b)=>a.priority-b.priority || a.qname.localeCompare(b.qname));
    const firedBy = db.db.prepare(`SELECT s.qname,f.path,json_extract(e.meta,'$.call_sites[0].line') AS line
      FROM edges e JOIN symbols s ON s.id=e.src JOIN files f ON f.id=s.file_id
      WHERE e.dst=? AND e.type IN (SELECT kind FROM edge_roles WHERE role='fires')
      ORDER BY s.qname LIMIT ?`).all(entity.id,n+1) as {qname:string;path:string;line:number}[];
    const firedByTotal = (db.db.prepare(`SELECT count(*) c FROM edges e JOIN symbols s ON s.id=e.src
      WHERE e.dst=? AND e.type IN (SELECT kind FROM edge_roles WHERE role='fires')`).get(entity.id) as {c:number}).c;
    return {name:entity.name,kind:entity.kind,framework:entity.framework,pattern:JSON.parse(entity.meta || '{}').pattern === true,
      firedBy:firedBy.slice(0,n),handlers:result.slice(0,n),removals:removals.slice(0,n),handlersTotal:resolvedTotal+unresolvedTotal,firedByTotal,
      truncated:resolvedTotal+unresolvedTotal>n || firedByTotal>n || removals.length>n};
  });
}

/**
 * Registrations whose hook name a framework pass could not read statically,
 * e.g. a variable or a constant with no single string value. Counted so that an
 * empty hook lookup can say how many registrations it could not have matched.
 * Only calls the pass marked as `listens`: a computed name at a firing or
 * removal site cannot hide a handler.
 */
export function unresolvedHookRegistrations(db: GraphDb, limit = 3): { total: number; sites: { path: string; line: number }[] } {
  const where = `json_extract(r.meta,'$.dynamic_hook.unresolved') = 1 AND json_extract(r.meta,'$.dynamic_hook.role') = 'listens'`;
  const total = (db.db.prepare(`SELECT count(*) c FROM refs r WHERE ${where}`).get() as { c: number }).c;
  const sites = total ? db.db.prepare(`SELECT f.path,r.line FROM refs r JOIN files f ON f.id=r.file_id WHERE ${where} ORDER BY f.path,r.line LIMIT ?`)
    .all(Math.max(0, limit)) as { path: string; line: number }[] : [];
  return { total, sites };
}

export interface EntityHit {
  id: string;
  framework: string;
  kind: string;
  name: string;
  definedBy: string | null;
  /** Compact public facts selected by the framework pack, without manifest bodies. */
  metadata?: Record<string,unknown>;
  path: string | null;
  line: number | null;
}

export function findEntity(
  db: GraphDb,
  query: { name?: string; kind?: string; framework?: string },
  limit?: number,
): Bounded<EntityHit> {
  const n = clamp(limit);
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (query.name) { where.push(`(en.name = ? OR en.name LIKE ?)`); args.push(query.name, `%${query.name}%`); }
  if (query.kind) { where.push(`en.kind = ?`); args.push(query.kind); }
  if (query.framework) { where.push(`en.framework = ?`); args.push(query.framework); }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const rows = db.db
    .prepare(
      `SELECT en.id, en.framework, en.kind, en.name, en.defined_by AS definedBy,
              COALESCE(json_extract(en.meta,'$.header_path'),json_extract(en.meta,'$.path')) AS path, json_extract(en.meta,'$.line') AS line,
              json_extract(en.meta,'$.public_meta') AS publicMeta
         FROM entities en ${clause}
        ORDER BY en.kind, en.name LIMIT ?`,
    )
    .all(...args, n + 1) as (EntityHit & {publicMeta:string|null})[];

  const total = db.db.prepare(`SELECT count(*) c FROM entities en ${clause}`).get(...args) as { c: number };
  return bounded(rows.map(({publicMeta,...row}) => publicMeta ? {...row,metadata:JSON.parse(publicMeta)} : row), n, total.c);
}

// ------------------------------------------------------------------- impact

export interface ImpactHit {
  id: string;
  qname: string;
  kind: string;
  path: string;
  line: number;
  /** Hops from the changed symbol. 1 is a direct caller. */
  depth: number;
  confidence: number;
}

/**
 * What could break if this symbol changes.
 *
 * Reverse reachability over control-flow edges, including hook dispatch, so a
 * WordPress handler's blast radius includes everything that fires its hook.
 * Bounded by depth and by a frontier cap: capping the recursive term rather
 * than the result set measured 6x faster on a 1.7M-edge graph.
 */
export function impactOf(
  db: GraphDb,
  id: string,
  options: { depth?: number; limit?: number; minConfidence?: number } = {},
): Bounded<ImpactHit> {
  const n = clamp(options.limit);
  const result = trace(db, id, {up:true, depth:options.depth??3, limit:n+1, minConfidence:options.minConfidence??0.5});
  const items = result.items.filter((item) => item.id !== id && item.path);
  return {items:items.slice(0,n),truncated:result.truncated||items.length>n,total:items.length};
}

// ------------------------------------------------------------- context pack

export interface ContextPack {
  query: string;
  symbols: (SymbolDetail & { why: string })[];
  hooks: HookInfo[];
  entities: EntityHit[];
  /** Rough character count of the pack, so a caller can budget. */
  size: number;
  truncated: boolean;
}

/**
 * One call that returns what an agent needs to start a task.
 *
 * The dominant token cost is round trips -- eight calls to assemble what one
 * should return. This bundles the search hits, their immediate neighbourhood,
 * inline source where small, and any framework hooks or entities matching the
 * task description, under a character budget.
 */
export function contextPack(
  db: GraphDb,
  query: string,
  options: { budget?: number; limit?: number } = {},
): ContextPack {
  const budget = options.budget ?? 12_000;
  const limit = clamp(options.limit ?? 8);

  const found = search(db, query, limit, {preferFirstParty:true}).items;
  const words = query.match(/[\p{L}\p{N}_$]+/gu) ?? [];
  const identifiers = words.filter((word) => word.includes('_') || /[a-z][A-Z]/.test(word));
  const named = new Set(identifiers.length ? identifiers : [query.trim()]);
  const requested = found.filter((hit) => named.has(hit.name) || named.has(hit.qname));
  const hits = requested.length ? requested : found;
  const symbols: (SymbolDetail & { why: string })[] = [];
  let size = 0;
  let truncated = false;

  const push = (id: string, why: string): boolean => {
    if (symbols.some((s) => s.id === id)) return true;
    const detail = getSymbol(db, id);
    if (!detail) return true;
    const cost = (detail.inlineSource?.length ?? 0) + (detail.doc?.length ?? 0) + (detail.signature?.length ?? 0) + 120;
    if (size + cost > budget) { truncated = true; return false; }
    size += cost;
    symbols.push({ ...detail, why });
    return true;
  };

  for (const hit of hits) if (!push(hit.id, 'matched the query')) break;

  // Named-function questions need their implementations and outgoing helpers,
  // rather than unrelated callers that happened to repeat the search words.
  for (const seed of requested.length ? hits : hits.slice(0, 1)) {
    if(truncated)break;
    for (const c of callees(db, seed.id, { limit: 3 }).items) {
      if (!push(c.id, `called by ${seed.name}`)) break;
    }
    if(!requested.length)for (const c of callers(db, seed.id, { limit: 3 }).items) {
      if (!push(c.id, `calls ${seed.name}`)) break;
    }
  }

  const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const hooks = terms.flatMap((t) => resolveHook(db, t, 10)).slice(0, 3);
  const entities = terms.flatMap((t) => findEntity(db, { name: t }, 5).items).slice(0, 5);

  return { query, symbols, hooks, entities, size, truncated };
}

// --------------------------------------------------------------------- path

export interface PathStep {
  id: string;
  qname: string;
  path: string;
  line: number;
}

/** Shortest control-flow path between two symbols, or null. */
export function pathBetween(db: GraphDb, from: string, to: string, maxDepth = 6): PathStep[] | null {
  return shortestPath(db, from, to, maxDepth);
}

// -------------------------------------------------------------- blind spots

/**
 * Per-language vocabulary, as the registry hands it over.
 *
 * Query deliberately takes the vocabulary as a parameter rather than importing
 * the registry: the classification is data, and keeping it a parameter is what
 * stops language names from leaking into the retrieval layer.
 */
export type Vocabulary = ReadonlyMap<
  string,
  { readonly builtins: ReadonlySet<string>; readonly globals: ReadonlySet<string> }
>;

/**
 * Why a reference has no target.
 *
 * `builtin`, `global` and `platform` are correct outcomes -- the definition is
 * not in the repository, so no resolver could ever find it. `platform` is the
 * framework the repository runs on, named by a pack's catalog: a plugin's
 * calls into its host. `unknown` is the residue that
 * actually measures how blind the packs still are, and the only tier worth
 * looking at when improving resolution.
 */
export type RefClass = 'builtin' | 'global' | 'platform' | 'dependency' | 'undeclared' | 'unknown';

export function classifyUnresolved(
  vocabulary: Vocabulary,
  lang: string | null,
  name: string,
  receiver: string | null,
  /** The module an import statement said this name comes from, if any. */
  externalModule?: string | null,
  /** True when nothing in the index declares this name at all. */
  undeclared?: boolean | null,
  /** The runtime or library global the resolver matched this receiver's root to. */
  runtime?: string | null,
  /** The platform declaration the resolver matched this reference to. */
  platform?: string | null,
): RefClass {
  // The resolver matched an import's target (or the name) to a platform
  // catalog, which is more specific than the import naming some module.
  if (platform) return 'platform';
  // Evidence beats vocabulary: an import statement naming the module is a fact
  // about this reference, while the builtin lists are a guess about the name.
  if (externalModule) return 'dependency';
  // The resolver already matched the receiver's root against this vocabulary --
  // `$( root ).find()` is a call on `$`, which comparing the receiver whole
  // cannot see.
  if (runtime) return 'global';
  const vocab = lang ? vocabulary.get(lang) : undefined;
  if (!vocab) return 'unknown';
  // A receiver decides the question on its own: `Math.round` is external
  // because `Math` is, whatever `round` happens to mean elsewhere.
  if (receiver) {
    if (vocab.globals.has(receiver) || vocab.builtins.has(receiver)) return 'global';
    return undeclared ? 'undeclared' : 'unknown';
  }
  if (vocab.builtins.has(name)) return 'builtin';
  if (vocab.globals.has(name)) return 'global';
  // Last: a name the index never declares cannot be something we failed to
  // pick. What is left in `unknown` is a name that IS declared here, which is
  // the only tier worth working through.
  return undeclared ? 'undeclared' : 'unknown';
}

export interface BlindSpot {
  name: string;
  receiver: string | null;
  lang: string | null;
  /** For the dependency tier: the module the import statement named. */
  module: string | null;
  category: RefClass;
  count: number;
  /** One file the name appears in, so the row is actionable without a query. */
  example: string;
}

interface UnresolvedGroup {
  name: string;
  receiver: string | null;
  lang: string | null;
  module: string | null;
  undeclared: number | null;
  runtime: string | null;
  platform: string | null;
  n: number;
  example: string;
}

/**
 * Distinct unresolved (name, receiver, language) triples, most frequent first.
 *
 * Grouping in SQL rather than classifying row by row keeps this proportional to
 * the number of distinct names, not to the reference count -- on WordPress core
 * that is tens of thousands of rows instead of hundreds of thousands.
 */
function unresolvedGroups(db: GraphDb): UnresolvedGroup[] {
  return db.db
    .prepare(
      `SELECT r.name, r.receiver, f.lang,
              json_extract(r.meta, '$.external') AS module,
              json_extract(r.meta, '$.undeclared') AS undeclared,
              json_extract(r.meta, '$.runtime') AS runtime,
              json_extract(r.meta, '$.platform.qname') AS platform,
              count(*) AS n, min(f.path) AS example
         FROM refs r JOIN files f ON f.id = r.file_id
        WHERE r.resolved_symbol IS NULL
        GROUP BY r.name, r.receiver, f.lang, module, undeclared, runtime, platform
        ORDER BY n DESC, r.name`,
    )
    .all() as UnresolvedGroup[];
}

export interface UnresolvedBreakdown {
  total: number;
  builtin: number;
  global: number;
  platform: number;
  dependency: number;
  undeclared: number;
  unknown: number;
}

/**
 * How the unresolved backlog splits between "no definition exists" and
 * "the packs are blind here".
 *
 * Without this a coverage percentage is unreadable: most of what any resolver
 * misses is the standard library, and quoting the combined number understates
 * the index while hiding the part that is genuinely fixable.
 */
export function unresolvedBreakdown(db: GraphDb, vocabulary: Vocabulary): UnresolvedBreakdown {
  const out: UnresolvedBreakdown = {
    total: 0, builtin: 0, global: 0, platform: 0, dependency: 0, undeclared: 0, unknown: 0,
  };
  for (const g of unresolvedGroups(db)) {
    out.total += g.n;
    out[classifyUnresolved(vocabulary, g.lang, g.name, g.receiver, g.module, Boolean(g.undeclared), g.runtime, g.platform)] += g.n;
  }
  return out;
}

export interface ConfidenceSplit {
  total: number;
  /** Resolved at 0.5 or above: an answer an agent can act on. */
  confident: number;
  /** Resolved below 0.5: a best guess with a candidate list, not an answer. */
  ambiguous: number;
  unresolved: number;
}

/**
 * What a coverage percentage hides.
 *
 * "69% resolved" counts the ambiguous rung, which is a recorded candidate list
 * rather than an answer -- on WordPress core that is 43,271 references, more
 * than a quarter of the repository. Reporting the two together flatters the
 * index and, worse, points work at the wrong place: with declaredness now
 * checked properly, almost nothing is left unresolved that could have been
 * resolved, so the ambiguous tier is where the remaining precision lives.
 */
export function confidenceSplit(db: GraphDb): ConfidenceSplit {
  const one = (sql: string) => db.db.query<{ c: number }, []>(sql).get()?.c ?? 0;
  return {
    total: one(`SELECT count(*) c FROM refs`),
    confident: one(`SELECT count(*) c FROM refs WHERE confidence >= 0.5`),
    ambiguous: one(`SELECT count(*) c FROM refs WHERE resolved_symbol IS NOT NULL AND confidence < 0.5`),
    unresolved: one(`SELECT count(*) c FROM refs WHERE resolved_symbol IS NULL`),
  };
}

export interface BlindSpotOptions {
  limit?: number;
  /** Restrict to one tier; `unknown` is the one worth working through. */
  category?: RefClass;
}

export function blindSpots(
  db: GraphDb,
  vocabulary: Vocabulary,
  options: BlindSpotOptions = {},
): Bounded<BlindSpot> {
  const n = clamp(options.limit);
  const rows = unresolvedGroups(db)
    .map((g) => ({
      name: g.name,
      receiver: g.receiver,
      lang: g.lang,
      module: g.module,
      category: classifyUnresolved(vocabulary, g.lang, g.name, g.receiver, g.module, Boolean(g.undeclared), g.runtime, g.platform),
      count: g.n,
      example: g.example,
    }))
    .filter((r) => !options.category || r.category === options.category);
  return bounded(rows, n, rows.length);
}
