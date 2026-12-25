import { parseDoc } from '@saguri/parse';
import { readFileSync } from 'node:fs';
import { type GraphDb, entityId } from '@saguri/core';
import { ConstantFolder, type Literal } from '../../support/src/facts.ts';
import { blockAt, blockFolders } from './blocks.ts';
import { classesOf, lateBoundStrings, loopKeysOf, nearestMethod, thisCallbackUnder } from '../../support/src/php-source.ts';

/**
 * The WordPress hook graph.
 *
 * This is the capability the whole project exists for: following an action or
 * filter from where it fires to every handler, across plugin and theme
 * boundaries. A positional pub/sub configuration cannot express it: hook names
 * are not always string literals, event nodes keyed on a bare name would let a
 * WordPress action and a JavaScript event of the same name collide, and
 * registrations written outside a declaration -- exactly the plugin-bootstrap
 * case -- must still be kept.
 *
 * The pass runs entirely against the database. Literal call arguments were
 * stored on each reference during extraction, so nothing here re-parses source.
 */

export interface HookCall {
  /** Function whose call this is, e.g. `add_action`. */
  fn: string;
  /** Index of the argument holding the hook name. */
  nameArg: number;
  /** Index of the argument holding the callback, when there is one. */
  callbackArg?: number;
  priorityArg?: number;
  kind: 'action' | 'filter';
  role: 'fires' | 'listens' | 'removes';
}

/**
 * Registration functions, declaratively.
 *
 * Everything below is data rather than code because the shapes are regular.
 * The moment a framework needs something this cannot express -- Frappe's
 * `hooks.py` dict, for instance -- the pass is ordinary TypeScript and can just
 * do it, which is the point of scripted passes over a config-only surface.
 */
export const HOOK_CALLS: readonly HookCall[] = [
  { fn: 'do_action', nameArg: 0, kind: 'action', role: 'fires' },
  { fn: 'do_action_ref_array', nameArg: 0, kind: 'action', role: 'fires' },
  { fn: 'do_action_deprecated', nameArg: 0, kind: 'action', role: 'fires' },
  { fn: 'apply_filters', nameArg: 0, kind: 'filter', role: 'fires' },
  { fn: 'apply_filters_ref_array', nameArg: 0, kind: 'filter', role: 'fires' },
  { fn: 'apply_filters_deprecated', nameArg: 0, kind: 'filter', role: 'fires' },

  { fn: 'add_action', nameArg: 0, callbackArg: 1, priorityArg: 2, kind: 'action', role: 'listens' },
  { fn: 'add_filter', nameArg: 0, callbackArg: 1, priorityArg: 2, kind: 'filter', role: 'listens' },

  { fn: 'remove_action', nameArg: 0, callbackArg: 1, priorityArg: 2, kind: 'action', role: 'removes' },
  { fn: 'remove_filter', nameArg: 0, callbackArg: 1, priorityArg: 2, kind: 'filter', role: 'removes' },
];

export interface EntityCall {
  fn: string;
  nameArg: number;
  kind: string;
  /** Extra literal arguments worth keeping, by index and label. */
  extra?: Record<number, string>;
  /** Callbacks WordPress runs later: an argument, or keys of an options array in it. */
  callbacks?: { arg: number; keys?: string[] }[];
}

/**
 * Framework objects that become first-class nodes.
 *
 * REST routes are not here: a route is its namespace and path joined, with
 * callbacks inside an options array, and the facts pass builds it whole.
 */
export const ENTITY_CALLS: readonly EntityCall[] = [
  { fn: 'register_post_type', nameArg: 0, kind: 'post_type' },
  { fn: 'register_taxonomy', nameArg: 0, kind: 'taxonomy' },
  { fn: 'register_post_status', nameArg: 0, kind: 'post_status' },
  ...['register_meta', 'register_post_meta', 'register_term_meta'].map((fn) => ({ fn, nameArg: 1, kind: 'meta', callbacks: [{ arg: 2, keys: ['sanitize_callback', 'auth_callback'] }] })),
  { fn: 'wp_register_ability', nameArg: 0, kind: 'ability', callbacks: [{ arg: 1, keys: ['execute_callback', 'permission_callback'] }] },
  { fn: 'add_shortcode', nameArg: 0, kind: 'shortcode' },
  { fn: 'register_block_type', nameArg: 0, kind: 'block', callbacks: [{ arg: 1, keys: ['render_callback'] }] },
  { fn: 'register_block_type_from_metadata', nameArg: 0, kind: 'block', callbacks: [{ arg: 1, keys: ['render_callback'] }] },
  // The third argument was the sanitize callback itself before it was an options array.
  { fn: 'register_setting', nameArg: 1, kind: 'setting', callbacks: [{ arg: 2 }, { arg: 2, keys: ['sanitize_callback'] }] },
  { fn: 'add_settings_section', nameArg: 0, kind: 'settings_section', extra: { 3: 'page' }, callbacks: [{ arg: 2 }] },
  // A settings page field: its id is the option the page edits.
  { fn: 'add_settings_field', nameArg: 0, kind: 'setting', extra: { 3: 'page' }, callbacks: [{ arg: 2 }] },
  { fn: 'add_meta_box', nameArg: 0, kind: 'meta_box', callbacks: [{ arg: 2 }] },
  { fn: 'wp_add_dashboard_widget', nameArg: 0, kind: 'dashboard_widget', callbacks: [{ arg: 2 }, { arg: 3 }] },
  { fn: 'wp_register_script', nameArg: 0, kind: 'script' },
  { fn: 'wp_enqueue_script', nameArg: 0, kind: 'script' },
  { fn: 'wp_register_style', nameArg: 0, kind: 'style' },
  { fn: 'wp_enqueue_style', nameArg: 0, kind: 'style' },
  { fn: 'wp_schedule_event', nameArg: 2, kind: 'cron_event' },
  { fn: 'wp_schedule_single_event', nameArg: 1, kind: 'cron_event' },
  { fn: 'register_activation_hook', nameArg: 1, kind: 'lifecycle', callbacks: [{ arg: 1 }] },
  { fn: 'register_deactivation_hook', nameArg: 1, kind: 'lifecycle', callbacks: [{ arg: 1 }] },
  { fn: 'register_uninstall_hook', nameArg: 1, kind: 'lifecycle', callbacks: [{ arg: 1 }] },
];

const FRAMEWORK = 'wordpress';
type Catalog = {version:string;hooks:{name:string;kind:string;summary:string;description:string;args:number}[]};
let catalog:Catalog|undefined;
let coreHooks:Map<string,Catalog['hooks'][number]>|undefined;
function coreHook(kind:string,name:string) {
  if(!coreHooks){
    catalog=JSON.parse(readFileSync(new URL('./core-hooks.json',import.meta.url),'utf8')) as Catalog;
    coreHooks=new Map(catalog.hooks.map((hook)=>[hook.kind+':'+hook.name,hook]));
  }
  return coreHooks.get(kind+':'+name);
}

type Arg =
  | { kind: 'string'; value: string; constant?: string; confidence?: number }
  | { kind: 'int'; value: number }
  | { kind: 'array'; value: string[] }
  | { kind: 'closure'; line: number }
  | { kind: 'pattern'; prefix: string; segments?: string[]; raw: string }
  | { kind: 'expr'; value: string }
  | { kind: 'const'; target: string; raw: string; late?: boolean; parent?: boolean; fallback?: string };

interface RefRow {
  id: number;
  name: string;
  meta: string;
  file_id: number;
  path: string;
  line: number;
  col: number;
  off: number;
  owner: string | null;
  owner_qname: string | null;
  receiver: string | null;
}

export interface HookPassResult {
  entities: number;
  edges: number;
  notes: string[];
}

export function runHookPass(db: GraphDb): HookPassResult {
  const raw = db.db;
  raw.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', ['wp:fires', 'fires']);
  raw.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', ['wp:fires', 8]);
  raw.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', ['wp:dispatches', 'dispatches']);
  raw.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', ['wp:dispatches', 8]);
  raw.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', ['wp:listens', 'listens']);
  raw.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', ['wp:removes', 'removes']);
  const result: HookPassResult = { entities: 0, edges: 0, notes: [] };
  const constants = new ConstantFolder(db, result.notes);

  const byFn = new Map(HOOK_CALLS.map((h) => [h.fn, h]));
  const entityByFn = new Map(ENTITY_CALLS.map((e) => [e.fn, e]));
  const names = [...byFn.keys(), ...entityByFn.keys()];

  // Attribute each call to the symbol it was written in, by scope rather than
  // by line. A top-level add_action() in a plugin bootstrap has no enclosing
  // declaration, so `owner` is null there and the file itself carries the edge.
  raw.exec(`DROP TABLE IF EXISTS _owner`);
  const placeholders = names.map(() => '?').join(',');
  raw.run(`
    CREATE TEMP TABLE _owner AS
    WITH RECURSIVE up(scope_id, cur, depth) AS (
      SELECT DISTINCT scope_id, scope_id, 0 FROM refs WHERE name IN (${placeholders}) AND scope_id IS NOT NULL
      UNION ALL
      SELECT u.scope_id, s.parent_id, u.depth + 1
        FROM up u JOIN scopes s ON s.id = u.cur
       WHERE s.parent_id IS NOT NULL AND u.depth < 64
    )
    SELECT u.scope_id AS scope_id, sc.symbol_id AS symbol_id, MIN(u.depth) AS depth
      FROM up u JOIN scopes sc ON sc.id = u.cur
     WHERE sc.symbol_id IS NOT NULL
     GROUP BY u.scope_id
  `, names);
  raw.exec(`CREATE UNIQUE INDEX _owner_sid ON _owner(scope_id)`);

  const rows = raw
    .prepare(
      `SELECT r.id, r.name, r.meta, r.file_id, f.path, r.line, r.col, r.off, r.receiver,
              o.symbol_id AS owner, s.qname AS owner_qname
         FROM refs r
         JOIN files f ON f.id = r.file_id
         LEFT JOIN _owner o  ON o.scope_id = r.scope_id
         LEFT JOIN symbols s ON s.id = o.symbol_id
        WHERE r.name IN (${placeholders})`,
    )
    .all(...names) as RefRow[];

  const insertEntity = raw.prepare(
    `INSERT INTO entities (id, framework, kind, name, defined_by, meta)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET meta = excluded.meta`,
  );
  const insertEdge = raw.prepare(
    `INSERT INTO edges (src, dst, type, confidence, weight, meta)
     VALUES (?, ?, ?, ?, 1.0, ?)
     ON CONFLICT(src, dst, type) DO UPDATE SET
       weight = weight + 1.0,
       confidence = MAX(confidence, excluded.confidence),
       meta = excluded.meta`,
  );

  const folders = blockFolders(raw);
  const seenEntities = new Set<string>();
  const addEntity = (kind: string, name: string, definedBy: string | null, meta: Record<string, unknown>) => {
    const id = entityId(FRAMEWORK, kind, name);
    const core = coreHook(kind,name);
    if(core)meta={catalog_version:catalog!.version,summary:core.summary,description:core.description,accepted_args:core.args,...meta};
    if (!seenEntities.has(id)) {
      seenEntities.add(id);
      result.entities++;
    }
    insertEntity.run(id, FRAMEWORK, kind, name, definedBy, JSON.stringify(meta));
    return id;
  };
  const addEdge = (src: string, dst: string, type: string, confidence: number, meta: Record<string, unknown>) => {
    const previous = raw.prepare('SELECT meta FROM edges WHERE src=? AND dst=? AND type=?').get(src,dst,type) as {meta:string}|undefined;
    if (previous) { const old = JSON.parse(previous.meta); meta = {...old,...meta,call_sites:[...(old.call_sites ?? []),...(meta.call_sites as unknown[] ?? [])],registrations:[...(old.registrations ?? []),...(meta.registrations as unknown[] ?? [])]}; }
    insertEdge.run(src, dst, type, confidence, JSON.stringify(meta));
    result.edges++;
  };

  for (const row of rows) {
    const args = constants.fold(parseArgs(row.meta) as Literal[]) as Arg[];
    const documentation = JSON.parse(row.meta).doc;
    if (typeof documentation === 'string') {const hook = byFn.get(row.name);const name=args[hook?.nameArg??0];if(hook && name?.kind==='string'){const fields=parseDoc(documentation);addEntity(hook.kind,name.value,row.owner,{summary:fields.summary,doc_fields:fields});}}
    const hook = byFn.get(row.name);
    const entity = entityByFn.get(row.name);

    // Top-level registrations attribute to the file symbol, which the
    // language pack emits precisely so bootstrap code is not lost.
    const owner = row.owner;
    if (!owner) {
      result.notes.push(`${row.path}:${row.line} ${row.name}: no symbol to attribute to`);
      continue;
    }

    // A hook loader: `$this->loader->add_action( 'hook', $component, 'method', 10 )`
    // stores the pair and registers `[ $component, 'method' ]` later. A third
    // argument that is a method name (a priority never is) marks the form; each
    // class the component can hold gives one registration.
    const callbackAt = hook?.callbackArg;
    const methodArg = callbackAt === undefined ? undefined : args[callbackAt + 1];
    if (hook && callbackAt !== undefined && row.receiver && row.receiver !== '$this' && methodArg?.kind === 'string') {
      const method = String(methodArg.value);
      // Subclasses that inherit the method share one handler: register it once.
      const seen = new Set<string>();
      const classes = classesOf(raw, db.info.root, owner, args[callbackAt] as Literal | undefined).filter((cls) => {
        const target = nearestMethod(raw, cls, method) ?? `${cls}::${method}`;
        if (seen.has(target)) return false;
        seen.add(target);
        return true;
      });
      for (const cls of classes) {
        const shifted = args.filter((_, index) => index !== callbackAt + 1);
        shifted[callbackAt] = { kind: 'array', value: [cls, method] } as Arg;
        handleHook(row, shifted, hook, owner, addEntity, addEdge, raw, result);
      }
      if (classes.length) continue;
    }
    // `register_post_type( static::get_slug(), ... )` in a base class names
    // one entity per subclass that returns a literal slug.
    const nameIndex = hook?.nameArg ?? entity?.nameArg;
    const named = nameIndex === undefined ? [] : lateBoundStrings(raw, db.info.root, owner, args[nameIndex]);
    // `foreach ( $this->get_fields() as $name => ... ) add_settings_field( $name, ... )`.
    const keyed = entity && nameIndex !== undefined && !named.length ? loopKeysOf(raw, db.info.root, owner, args[nameIndex], constants) : [];
    // Other late-bound arguments with one value (a settings page `static::get_slug()`).
    const settled = args.map((arg, index) => {
      if (index === nameIndex) return arg;
      const values = lateBoundStrings(raw, db.info.root, owner, arg);
      return values.length === 1 ? { kind: 'string', value: values[0]!.value, confidence: values[0]!.confidence } as Arg : arg;
    });
    const variants = named.length
      ? named.map((name) => settled.map((arg, index) => index === nameIndex ? { kind: 'string', value: name.value, confidence: name.confidence } as Arg : arg))
      : keyed.length
        ? keyed.map((key) => settled.map((arg, index) => index === nameIndex ? { kind: 'string', value: key } as Arg : arg))
        : [settled];
    for (const [index, variant] of variants.entries()) {
      if (hook) {
        handleHook(row, variant, hook, owner, addEntity, addEdge, raw, result);
      } else if (entity) {
        handleEntity(row, variant, entity, owner, named[index]?.classQname ?? null, addEntity, addEdge, db, folders, result);
      }
    }
  }

  // A lexical add/remove pair is evidence of a temporary registration, not a
  // claim that both calls execute on every runtime path.
  for (const edge of raw.prepare("SELECT src,dst,meta FROM edges WHERE type='wp:listens'").all() as {src:string;dst:string;meta:string}[]) {
    const removal = raw.prepare("SELECT meta FROM edges WHERE src=? AND dst=? AND type='wp:removes'").get(edge.src,edge.dst) as {meta:string}|undefined;
    if (!removal) continue;
    const removed = JSON.parse(removal.meta).registrations ?? [];
    const meta = JSON.parse(edge.meta);
    let changed = false;
    for (const registration of meta.registrations ?? []) {
      const pair = removed.find((item:any) => item.callback_name === registration.callback_name && item.priority === registration.priority && item.site.path === registration.site.path && item.site.off > registration.site.off);
      if (pair) { registration.scope_pair = {kind:'lexical_add_remove',removal_site:pair.site}; changed = true; }
    }
    if (changed) {
      raw.run("UPDATE edges SET meta=? WHERE src=? AND dst=? AND type='wp:listens'",[JSON.stringify(meta),edge.src,edge.dst]);
      for (const registration of meta.registrations ?? []) if (registration.target_id && registration.scope_pair) {
        const dispatched = raw.prepare("SELECT meta FROM edges WHERE src=? AND dst=? AND type='wp:dispatches'").get(edge.dst,registration.target_id) as {meta:string}|undefined;
        if (dispatched) { const data=JSON.parse(dispatched.meta); for(const item of data.registrations ?? []) if(item.site.path===registration.site.path && item.site.off===registration.site.off)item.scope_pair=registration.scope_pair; raw.run("UPDATE edges SET meta=? WHERE src=? AND dst=? AND type='wp:dispatches'",[JSON.stringify(data),edge.dst,registration.target_id]); }
      }
    }
  }

  const hooks = raw.prepare("SELECT id,kind,name,meta FROM entities WHERE framework='wordpress' AND kind IN ('action','filter') ORDER BY id").all() as {id:string;kind:string;name:string;meta:string}[];
  for (const pattern of hooks.filter((item) => JSON.parse(item.meta).pattern)) {
    const matcher = new RegExp('^' + pattern.name.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    for (const concrete of hooks.filter((item) => !JSON.parse(item.meta).pattern && item.kind === pattern.kind && matcher.test(item.name))) {
      for (const [from, to] of [[pattern.id, concrete.id], [concrete.id, pattern.id]]) {
        const firing = raw.prepare("SELECT 1 FROM edges WHERE dst=? AND type='wp:fires' LIMIT 1").get(from!);
        const listening = raw.prepare("SELECT 1 FROM edges WHERE src=? AND type='wp:dispatches' LIMIT 1").get(to!);
        if (firing && listening) addEdge(from!, to!, 'wp:matches', 0.7, {pattern:pattern.name});
      }
    }
  }
  raw.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', ['wp:matches', 7]);
  for (const row of rows) {
    const stored = raw.prepare('SELECT meta FROM refs WHERE id=?').get(row.id) as {meta:string};
    const meta = JSON.parse(stored.meta);
    if (!meta.dynamic_hook) continue;
    const kind = byFn.get(row.name)!.kind;
    const candidates = hooks.filter((item) => item.kind === kind && !JSON.parse(item.meta).pattern).map((item) => item.id);
    raw.run('UPDATE refs SET meta=? WHERE id=?', [JSON.stringify({...meta, dynamic_hook:{...meta.dynamic_hook,candidates}}),row.id]);
  }
  raw.exec(`DROP TABLE IF EXISTS _owner`);
  return result;
}

function parseArgs(meta: string): Arg[] {
  try {
    const parsed = JSON.parse(meta) as { args?: Arg[] };
    return parsed.args ?? [];
  } catch {
    return [];
  }
}

function handleHook(
  row: RefRow,
  args: Arg[],
  hook: HookCall,
  owner: string,
  addEntity: (kind: string, name: string, definedBy: string | null, meta: Record<string, unknown>) => string,
  addEdge: (src: string, dst: string, type: string, confidence: number, meta: Record<string, unknown>) => void,
  raw: GraphDb['db'],
  result: HookPassResult,
): void {
  const nameArg = args[hook.nameArg];
  if (!nameArg) return;

  // An interpolated hook name is a pattern, not a literal. Treating
  // `"save_post_{$type}"` as the hook `save_post_` would invent a hook and
  // attach every handler to it.
  let hookName: string;
  let confidence: number;
  let isPattern = false;
  if (nameArg.kind === 'string') {
    hookName = nameArg.value;
    // Below 1 only for a `static::` constant, which a subclass may redeclare.
    confidence = nameArg.confidence ?? 1.0;
  } else if (nameArg.kind === 'pattern') {
    hookName = (nameArg.segments ?? [nameArg.prefix, '*']).join('').replace(/\*+/g, '*');
    confidence = 1.0;
    isPattern = true;
  } else if (concatPieces(nameArg).some((part) => part.kind === 'string' && part.value)) {
    // `'prefix_' . $key`: the folded pieces are literal, the rest is a wildcard,
    // the same pattern an interpolated `"prefix_{$key}"` makes.
    hookName = concatPieces(nameArg).map((part) => part.kind === 'string' ? String(part.value ?? '') : '*').join('').replace(/\*+/g, '*');
    confidence = 1.0;
    isPattern = true;
  } else {
    result.notes.push(`${row.path}:${row.line} ${row.name}: hook name is not statically known${nameArg.kind === 'const' ? ` (${nameArg.raw})` : ''}`);
    raw.run('UPDATE refs SET meta=? WHERE id=?', [JSON.stringify({...JSON.parse(row.meta),dynamic_hook:{unresolved:true,role:hook.role,expression:nameArg,candidates:[]}}),row.id]);
    return;
  }
  if (isPattern && hookName === '*') {
    result.notes.push(`${row.path}:${row.line} ${row.name}: hook name is not statically known`);
    raw.run('UPDATE refs SET meta=? WHERE id=?', [JSON.stringify({...JSON.parse(row.meta),dynamic_hook:{unresolved:true,role:hook.role,expression:nameArg,candidates:[]}}),row.id]);
    return;
  }

  // Refs keep their meta across incremental runs: one marked dynamic before its
  // constant was declared must not stay counted as unresolved once it folds.
  const stored = JSON.parse(row.meta);
  if (stored.dynamic_hook) { delete stored.dynamic_hook; raw.run('UPDATE refs SET meta=? WHERE id=?', [JSON.stringify(stored), row.id]); }

  const entity = addEntity(hook.kind, hookName, null, { pattern: isPattern });
  const site = { path: row.path, line: row.line, col: row.col, off: row.off };

  const edgeType = hook.role === 'fires' ? 'wp:fires' : hook.role === 'listens' ? 'wp:listens' : 'wp:removes';
  if (hook.callbackArg === undefined) { addEdge(owner,entity,edgeType,confidence,{call_sites:[site]}); return; }

  const callbackArg = args[hook.callbackArg];
  if (!callbackArg) { addEdge(owner,entity,edgeType,confidence,{call_sites:[site]}); return; }

  const priority = hook.priorityArg !== undefined ? args[hook.priorityArg] : undefined;
  const priorityValue = priority?.kind === 'int' ? priority.value : 10;

  const target = resolveCallback(callbackArg, row, raw);
  const callbackName = callbackArg.kind === 'string' ? callbackArg.value : callbackArg.kind === 'array' ? callbackArg.value.join('::') : callbackArg.kind === 'closure' ? '{closure}' : callbackArg.kind === 'expr' ? callbackArg.value : callbackArg.kind === 'pattern' || callbackArg.kind === 'const' ? callbackArg.raw : String(callbackArg.value);
  const external = !target && callbackArg.kind === 'string';
  const resolution = target ? 'local' : external && /^__return_(?:true|false|null|empty_array|empty_string|zero)$/.test(callbackName) ? 'external' : 'unresolved';
  // Per registration, because edges between one hook and one callback merge
  // every site: a guessed receiver must not borrow a certain site's confidence.
  const registration = {callback:callbackArg,callback_name:callbackName,target_id:target?.id ?? null,target_confidence:target ? target.confidence * confidence : null,priority:priorityValue,resolution,external,site};
  addEdge(owner,entity,edgeType,confidence,{call_sites:[site],registrations:[registration]});
  if (hook.role === 'removes') return;
  if (!target) {
    result.notes.push(`${row.path}:${row.line} ${row.name}: callback not resolvable`);
    return;
  }

  if (hook.role === 'listens' && target.confidence >= 0.5 && !isPattern && /^wp_ajax_(?:nopriv_)?/.test(hookName)) {
    raw.run('INSERT OR IGNORE INTO entry_points VALUES(?,?)', [target.id, hookName.startsWith('wp_ajax_nopriv_') ? 'wordpress:ajax_public' : 'wordpress:ajax']);
  }

  // The edge that makes the hook graph traversable: hook -> handler.
  addEdge(entity, target.id, 'wp:dispatches', target.confidence * confidence, {
    priority: priorityValue,
    call_sites: [site],
    registrations: [registration],
  });
  // `[ $this, 'register_routes' ]` written in a base class runs whichever
  // class the object is: each subclass override is a handler too, at the
  // override-dispatch tier, as `$this->m()` in a base class is.
  if (callbackArg.kind === 'array' && LATE_BOUND_RECEIVERS.has(String(callbackArg.value[0]))) {
    for (const override of overridesOf(raw, target.id)) {
      const overrideConfidence = Math.min(OVERRIDE_DISPATCH, target.confidence) * confidence;
      addEdge(entity, override, 'wp:dispatches', overrideConfidence, {
        priority: priorityValue,
        dispatch: 'override',
        call_sites: [site],
        registrations: [{ ...registration, target_id: override, target_confidence: overrideConfidence, dispatch: 'override' }],
      });
    }
  }
}

/** The pieces of a partly folded concatenation, or none. */
function concatPieces(arg: Arg): { kind: string; value?: unknown }[] {
  const concat = (arg as unknown as { concat?: unknown }).concat;
  return Array.isArray(concat) ? concat as { kind: string; value?: unknown }[] : [];
}

/** Receivers whose runtime class may be a subclass of the class they are written in. */
const LATE_BOUND_RECEIVERS = new Set(['$this', 'static', 'static::class']);
/** The resolver's tier for a call written against a base and landing on an override. */
const OVERRIDE_DISPATCH = 0.7;

/** Methods of descendant classes that override `methodId`, nearest first. */
function overridesOf(raw: GraphDb['db'], methodId: string): string[] {
  const rows = raw.prepare(`WITH RECURSIVE m AS (SELECT name, substr(qname, 1, length(qname) - length(name) - 2) AS owner FROM symbols WHERE id = ? AND kind = 'method'),
      down(id, depth) AS (
        SELECT c.id, 0 FROM symbols c JOIN m ON c.qname = m.owner AND c.kind IN ('class','trait','interface')
        UNION SELECT e.src, down.depth + 1 FROM down JOIN edges e ON e.dst = down.id AND e.type IN ('extends','implements') AND e.confidence >= 0.5 WHERE down.depth < 8)
    SELECT DISTINCT o.id FROM down JOIN symbols c ON c.id = down.id JOIN m JOIN symbols o ON o.qname = c.qname || '::' || m.name AND o.kind = 'method'
     WHERE down.depth > 0 AND o.id != ? ORDER BY down.depth, o.id`).all(methodId, methodId) as { id: string }[];
  return rows.map((row) => row.id);
}

export interface CallbackTarget {
  id: string;
  confidence: number;
}

/** Where a callback was registered: the file, and the symbol the call is written in. */
export interface CallbackSite {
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
  const bySameFile = raw.prepare(
    `SELECT id FROM symbols WHERE file_id = ? AND qname = ? LIMIT 1`,
  );
  const byQname = raw.prepare(`SELECT id FROM symbols WHERE qname = ? ORDER BY id LIMIT 1`);
  const byName = raw.prepare(
    `SELECT id, count(*) OVER () AS n FROM symbols WHERE name = ? AND kind IN ('function','method') ORDER BY id LIMIT 1`,
  );

  if (arg.kind === 'closure') {
    // The closure symbol declared at that line in this file.
    const found = raw
      .prepare(`SELECT id FROM symbols WHERE file_id = ? AND line_start = ? AND name = '{closure}' LIMIT 1`)
      .get(row.file_id, arg.line) as { id: string } | null;
    return found ? { id: found.id, confidence: 1.0 } : null;
  }

  if (arg.kind === 'string') {
    // 'Class::method' or 'function_name'.
    if (arg.value.includes('::')) {
      const hit = (byQname.get(arg.value) ?? bySameFile.get(row.file_id, arg.value)) as { id: string } | null;
      if (hit) return { id: hit.id, confidence: 0.9 };
      const split = arg.value.lastIndexOf('::');
      const inherited = inheritedMethod(arg.value.slice(0, split).replace(/^\\+/, ''), arg.value.slice(split + 2), raw);
      return inherited ? { id: inherited, confidence: 0.8 } : null;
    }
    const exact = byQname.get(arg.value) as { id: string } | null;
    if (exact) return { id: exact.id, confidence: 0.9 };
    const loose = byName.get(arg.value) as { id: string; n: number } | null;
    return loose ? { id: loose.id, confidence: loose.n === 1 ? 0.8 : 0.35 } : null;
  }

  if (arg.kind === 'array' && arg.value.length === 2 && arg.value.every((part) => typeof part === 'string')) {
    const [written, method] = arg.value as [string, string];
    const receiver = SELF_RECEIVERS.has(written.toLowerCase()) ? 'self' : written;
    // `[$this, 'method']` -- the enclosing class owns the handler.
    if (receiver === '$this' || receiver === 'self') {
      const cls = enclosingClass(row, raw);
      if (cls) {
        const hit = byQname.get(`${cls}::${method}`) as { id: string } | null;
        if (hit) return { id: hit.id, confidence: 0.95 };
        // A controller usually inherits the handler from its base class.
        const inherited = inheritedMethod(cls, method, raw);
        if (inherited) return { id: inherited, confidence: 0.9 };
        // Registered in a trait: `$this` is whichever class uses it. One
        // handler shared by every such class is the handler.
        const users = traitUsers(cls, raw);
        const found = new Set(users.map((user) => (byQname.get(`${user}::${method}`) as { id: string } | null)?.id ?? inheritedMethod(user, method, raw)));
        if (users.length && found.size === 1 && !found.has(null)) return { id: [...found][0]!, confidence: 0.85 };
      }
    }
    // `['ClassName', 'method']` or `[$obj, 'method']`.
    const bare = receiver.replace(/^\$/, '');
    const hit = byQname.get(`${bare}::${method}`) as { id: string } | null;
    if (hit) return { id: hit.id, confidence: 0.85 };
    const inherited = inheritedMethod(bare, method, raw);
    if (inherited) return { id: inherited, confidence: 0.8 };

    const loose = byName.get(method) as { id: string; n: number } | null;
    return loose ? { id: loose.id, confidence: loose.n === 1 ? 0.6 : 0.3 } : null;
  }

  return null;
}

/**
 * The declaration of `method` that `cls` inherits, in PHP's order: the traits
 * the class uses (nested traits after them), then its parent class, and so on
 * up. Interfaces declare no bodies and are skipped.
 */
function inheritedMethod(cls: string, method: string, raw: GraphDb['db']): string | null {
  const bases = raw.prepare(`SELECT DISTINCT r.role, p.qname, p.kind FROM symbols c JOIN scopes sc ON sc.symbol_id = c.id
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
    const parent: { qname: string } | undefined = (bases.all(current) as { role: string; qname: string; kind: string }[]).find((row) => row.role === 'extends' && row.kind !== 'interface');
    current = parent && !visited.has(parent.qname) ? parent.qname : undefined;
    if (current) visited.add(current);
  }
  return null;
}

/** The classes that use a trait, directly or through another trait; empty for a class. */
function traitUsers(trait: string, raw: GraphDb['db']): string[] {
  const users = raw.prepare(`SELECT DISTINCT c.qname, c.kind FROM symbols p JOIN refs r ON r.resolved_symbol = p.id AND r.role = 'implements'
    JOIN scopes sc ON sc.id = r.scope_id JOIN symbols c ON c.id = sc.symbol_id
    WHERE p.qname = ? AND p.kind = 'trait' AND c.kind IN ('class', 'trait', 'enum') ORDER BY c.qname`);
  const out: string[] = [];
  const pending = [trait];
  const seen = new Set(pending);
  while (pending.length) {
    for (const row of users.all(pending.pop()!) as { qname: string; kind: string }[]) {
      if (seen.has(row.qname)) continue;
      seen.add(row.qname);
      if (row.kind === 'trait') pending.push(row.qname); else out.push(row.qname);
    }
  }
  return out;
}

/** Receivers that name the class the call is written in. */
const SELF_RECEIVERS = new Set(['self', 'static', '__class__', 'self::class', 'static::class', 'get_class($this)', 'get_class( $this )']);

/**
 * The class a registration is written in. A method's qname names it; a
 * closure or arrow function inside a method (the usual `rest_api_init`
 * callback) is found by walking up its scopes to the class that holds it.
 */
function enclosingClass(row: CallbackSite, raw: GraphDb['db']): string | null {
  if (row.owner_qname?.includes('::')) return row.owner_qname.split('::')[0]!;
  if (!row.owner) return null;
  const found = raw.prepare(`WITH RECURSIVE up(id, depth) AS (
      SELECT parent_id, 0 FROM scopes WHERE symbol_id = ?
      UNION ALL SELECT s.parent_id, u.depth + 1 FROM up u JOIN scopes s ON s.id = u.id WHERE s.parent_id IS NOT NULL AND u.depth < 64
    ) SELECT sym.qname, sym.kind FROM up u JOIN scopes sc ON sc.id = u.id JOIN symbols sym ON sym.id = sc.symbol_id
      WHERE sym.kind IN ('class', 'trait', 'enum', 'method', 'function', 'file')
        AND NOT (sym.kind = 'function' AND json_extract(sym.meta, '$.anonymous') = 1)
      ORDER BY u.depth LIMIT 1`).get(row.owner) as { qname: string; kind: string } | undefined;
  if (!found) return null;
  if (found.kind === 'method') return found.qname.split('::')[0]!;
  return found.kind === 'class' || found.kind === 'trait' || found.kind === 'enum' ? found.qname : null;
}

/** A callback nested in an options array, whose parts are stored one by one, in the shape `resolveCallback` reads. */
export function callable(arg: Literal | undefined): Literal | undefined {
  if (arg?.kind !== 'array' || !Array.isArray(arg.value) || arg.value.length !== 2) return arg;
  const parts = arg.value.map((part: unknown) => typeof part === 'string' ? part : (part as Literal)?.kind === 'string' || (part as Literal)?.kind === 'expr' ? String((part as Literal & { class?: string }).class ?? (part as Literal).value) : null);
  return parts.every((part) => part !== null) ? { kind: 'array', value: parts } : arg;
}

/**
 * The functions an entity's registration hands to WordPress to run later. In
 * a base class that registers one entity per subclass, `$this` is the subclass.
 */
function callbacksOf(row: RefRow, args: Arg[], spec: EntityCall, owner: string, runtimeClass: string | null, db: GraphDb): { role: string | null; target: CallbackTarget }[] {
  const out: { role: string | null; target: CallbackTarget }[] = [];
  for (const { arg, keys } of spec.callbacks ?? []) {
    const value = args[arg] as Literal | undefined;
    if (!value) continue;
    for (const key of keys ?? [null]) {
      // `$args['render_callback'] = [ $this, 'render' ];` before the call.
      const earlier = key && value.kind === 'expr' ? thisCallbackUnder(db.db, db.info.root, owner, String(value.value), key) : null;
      const written = earlier ? { kind: 'array', value: ['$this', earlier] } : key ? callable(value.properties?.[key]) : Object.keys(value.properties ?? {}).length ? undefined : value;
      const own = runtimeClass && Array.isArray(written?.value) && written.value[0] === '$this' ? nearestMethod(db.db, runtimeClass, String(written.value[1])) : null;
      const target = own ? { id: own, confidence: 0.9 } : written ? resolveCallback(written as Arg, row, db.db) : null;
      if (target && target.confidence >= 0.5) out.push({ role: key, target });
    }
  }
  return out;
}

function handleEntity(
  row: RefRow,
  args: Arg[],
  spec: EntityCall,
  owner: string,
  runtimeClass: string | null,
  addEntity: (kind: string, name: string, definedBy: string | null, meta: Record<string, unknown>) => string,
  addEdge: (src: string, dst: string, type: string, confidence: number, meta: Record<string, unknown>) => void,
  db: GraphDb,
  folders: Map<string, string>,
  result: HookPassResult,
): void {
  const written = args[spec.nameArg];
  const callbacks = callbacksOf(row, args, spec, owner, runtimeClass, db);
  for (const { target } of callbacks) db.db.run('INSERT OR IGNORE INTO entry_points VALUES(?,?)', [target.id, `wordpress:${spec.kind}`]);
  // A lifecycle callback has no name of its own: `[ $this, 'activate' ]` is named by the method it is.
  const handler = spec.kind === 'lifecycle' && written?.kind !== 'string' && callbacks[0]
    ? (db.db.prepare('SELECT qname FROM symbols WHERE id = ?').get(callbacks[0].target.id) as { qname: string }).qname : null;
  const block = spec.kind === 'block' && written?.kind !== 'string' ? blockAt(written as Literal | undefined, row.path, folders) : null;
  const nameArg: Arg | undefined = handler ?? block ? { kind: 'string', value: (handler ?? block)! } : written;
  if (!nameArg || nameArg.kind !== 'string') {
    if (nameArg) result.notes.push(`${row.path}:${row.line} ${row.name}: name is not a literal`);
    return;
  }

  const meta: Record<string, unknown> = { path: row.path, line: row.line };
  for (const [index, label] of Object.entries(spec.extra ?? {})) {
    const extra = args[Number(index)];
    if (extra && (extra.kind === 'string' || extra.kind === 'int')) meta[label] = extra.value;
  }

  // A block found by its folder keeps what its block.json says.
  const entity = block ? entityId(FRAMEWORK, spec.kind, block) : addEntity(spec.kind, nameArg.value, owner, meta);
  // Below 1 only for a `static::` constant, which a subclass may redeclare.
  addEdge(owner, entity, 'wp:registers', nameArg.confidence ?? 1.0, {
    call_sites: [{ path: row.path, line: row.line, col: row.col, off: row.off }],
  });
  const site = { path: row.path, line: row.line, col: row.col, off: row.off };
  for (const { role, target } of callbacks) {
    addEdge(entity, target.id, 'wp:dispatches', target.confidence * (nameArg.confidence ?? 1), { ...(role ? { role } : {}), call_sites: [site], registrations: [{ target_id: target.id, target_confidence: target.confidence, site }] });
  }
}
