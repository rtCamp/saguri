import { parseDoc } from '@saguri/parse';
import { type GraphDb, entityId } from '@saguri/core';
import { ConstantFolder, Facts, type Call, type Literal } from '../../support/src/facts.ts';
import {
  classesOf,
  lateBoundStrings,
  loopKeysOf,
  nearestMethod,
  thisCallbackUnder,
} from '../../support/src/php-source.ts';
import { scriptString } from '../../support/src/script-strings.ts';
import { type Arg, type CallbackTarget, resolveCallback } from './callbacks.ts';
import { ENTITY_CALLS, HOOK_CALLS, type EntityCall, type HookCall } from './hook-calls.ts';
import { FRAMEWORK, HookGraph } from './hook-graph.ts';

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

/** A call with the symbol it is written in, which every link starts from. */
type OwnedRow = RefRow & { owner: string };

const HOOK_BY_FN = new Map(HOOK_CALLS.map((h) => [h.fn, h]));
const ENTITY_BY_FN = new Map(ENTITY_CALLS.map((e) => [e.fn, e]));

export function runHookPass(db: GraphDb): { entities: number; edges: number; notes: string[] } {
  declareRoles(db.db);
  const graph = new HookGraph(db);
  const rows = registrationCalls(db.db);
  const constants = new ConstantFolder(db, graph.notes);
  for (const row of rows) readCall(db, graph, constants, row);
  linkAjaxRequests(db, graph);
  markScopePairs(db.db, graph);
  const hooks = storedHooks(db.db);
  linkPatterns(db.db, graph, hooks);
  listDynamicCandidates(db.db, rows, hooks);
  db.db.exec(`DROP TABLE IF EXISTS _owner`);
  return { entities: graph.entities, edges: graph.edges, notes: graph.notes };
}

function declareRoles(raw: GraphDb['db']): void {
  for (const role of ['fires', 'dispatches', 'listens', 'removes'])
    raw.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', [`wp:${role}`, role]);
  raw.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', ['wp:fires', 8]);
  raw.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', ['wp:dispatches', 8]);
  raw.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', ['wp:matches', 7]);
}

/** Every call to a hook or registration function, with the symbol it is written in. */
function registrationCalls(raw: GraphDb['db']): RefRow[] {
  const names = [...HOOK_BY_FN.keys(), ...ENTITY_BY_FN.keys()];

  // Attribute each call to the symbol it was written in, by scope rather than
  // by line. A top-level add_action() in a plugin bootstrap has no enclosing
  // declaration, so `owner` is null there and the file itself carries the edge.
  raw.exec(`DROP TABLE IF EXISTS _owner`);
  const placeholders = names.map(() => '?').join(',');
  raw.run(
    `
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
  `,
    names,
  );
  raw.exec(`CREATE UNIQUE INDEX _owner_sid ON _owner(scope_id)`);

  return raw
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
}

/** Records what one call says: the hook or object it names, and the handler it registers. */
function readCall(db: GraphDb, graph: HookGraph, constants: ConstantFolder, row: RefRow): void {
  const args = constants.fold(parseArgs(row.meta) as Literal[]) as Arg[];
  const hook = HOOK_BY_FN.get(row.name);
  const entity = ENTITY_BY_FN.get(row.name);
  if (hook) recordHookDoc(graph, row, args[hook.nameArg], hook);

  // Top-level registrations attribute to the file symbol, which the
  // language pack emits precisely so bootstrap code is not lost.
  if (!row.owner) {
    graph.notes.push(`${row.path}:${row.line} ${row.name}: no symbol to attribute to`);
    return;
  }
  const owned = row as OwnedRow;
  if (hook && readLoaderCall(db, graph, owned, args, hook)) return;
  if (hook) settleCallbackObject(db, owned, args, hook);

  const nameIndex = hook?.nameArg ?? entity!.nameArg;
  // `register_post_type( static::get_slug(), ... )` in a base class names
  // one entity per subclass that returns a literal slug.
  const named = lateBoundStrings(db.db, db.info.root, owned.owner, args[nameIndex]);
  // `foreach ( $this->get_fields() as $name => ... ) add_settings_field( $name, ... )`.
  const keyed =
    entity && !named.length ? loopKeysOf(db.db, db.info.root, owned.owner, args[nameIndex], constants) : [];
  const settled = settleLateBound(db, owned, args, nameIndex);
  const nameArgs: Arg[] = named.length
    ? named.map(({ value, confidence }) => ({ kind: 'string', value, confidence }))
    : keyed.map((value) => ({ kind: 'string', value }));
  const variants = nameArgs.length ? nameArgs.map((name) => settled.with(nameIndex, name)) : [settled];
  for (const variant of variants) {
    if (hook) recordHook(db.db, graph, owned, variant, hook);
    else recordEntity(graph, owned, variant, entity!);
  }
  if (entity?.kind === 'block') linkRenderCallbacks(db, graph, owned, named);
}

function recordHookDoc(graph: HookGraph, row: RefRow, name: Arg | undefined, hook: HookCall): void {
  const documentation = JSON.parse(row.meta).doc;
  if (typeof documentation !== 'string' || name?.kind !== 'string') return;
  const fields = parseDoc(documentation);
  graph.addEntity(hook.kind, name.value, row.owner, { summary: fields.summary, doc_fields: fields });
}

/**
 * A hook loader: `$this->loader->add_action( 'hook', $component, 'method', 10 )`
 * stores the pair and registers `[ $component, 'method' ]` later. A third
 * argument that is a method name (a priority never is) marks the form; each
 * class the component can hold gives one registration.
 */
function readLoaderCall(db: GraphDb, graph: HookGraph, row: OwnedRow, args: Arg[], hook: HookCall): boolean {
  const callbackAt = hook.callbackArg;
  if (callbackAt === undefined || !row.receiver || row.receiver === '$this') return false;
  const methodArg = args[callbackAt + 1];
  if (methodArg?.kind !== 'string') return false;
  const method = String(methodArg.value);
  // Subclasses that inherit the method share one handler: register it once.
  const byTarget = new Map<string, string>();
  for (const cls of classesOf(db.db, db.info.root, row.owner, args[callbackAt] as Literal | undefined)) {
    const target = nearestMethod(db.db, cls, method) ?? `${cls}::${method}`;
    if (!byTarget.has(target)) byTarget.set(target, cls);
  }
  for (const cls of byTarget.values()) {
    const shifted = args.filter((_, index) => index !== callbackAt + 1);
    shifted[callbackAt] = { kind: 'array', value: [cls, method] };
    recordHook(db.db, graph, row, shifted, hook);
  }
  return byTarget.size > 0;
}

/** `add_action( 'init', [ $logger, 'start' ] )`: puts the one class `$logger` holds in its place. */
function settleCallbackObject(db: GraphDb, row: OwnedRow, args: Arg[], hook: HookCall): void {
  const callbackAt = hook.callbackArg;
  const callback = callbackAt === undefined ? undefined : args[callbackAt];
  if (callback?.kind !== 'array' || !/^&?\$(?!this$)\w+$/.test(String(callback.value[0]))) return;
  const [variable, ...rest] = callback.value;
  const classes = classesOf(db.db, db.info.root, row.owner, {
    kind: 'expr',
    value: String(variable).replace('&', ''),
  });
  if (classes.length === 1) args[callbackAt!] = { ...callback, value: [classes[0]!, ...rest] };
}

/** Late-bound arguments other than the name that have one value (a settings page `static::get_slug()`). */
function settleLateBound(db: GraphDb, row: OwnedRow, args: Arg[], nameIndex: number): Arg[] {
  return args.map((arg, index) => {
    if (index === nameIndex) return arg;
    const [only, ...others] = lateBoundStrings(db.db, db.info.root, row.owner, arg);
    return only && !others.length ? { kind: 'string', value: only.value, confidence: only.confidence } : arg;
  });
}

/**
 * A block registered from a base class renders through the subclass:
 * `$args['render_callback'] = [ $this, 'render' ]` in `register_block()`.
 */
function linkRenderCallbacks(
  db: GraphDb,
  graph: HookGraph,
  row: OwnedRow,
  named: ReturnType<typeof lateBoundStrings>,
): void {
  if (!named.length) return;
  const method = thisCallbackUnder(db.db, db.info.root, row.owner, 'render_callback');
  if (!method) return;
  for (const name of named) {
    const target = nearestMethod(db.db, name.classQname, method);
    if (target)
      graph.addEdge(
        entityId(FRAMEWORK, 'block', name.value),
        target,
        'wp:dispatches',
        0.9 * name.confidence,
        { role: 'render_callback', call_sites: [siteOf(row)] },
      );
  }
}

/**
 * Only a hook some handler listens for is linked: the action name alone does
 * not say which of these a request reaches.
 */
function linkAjaxRequests(db: GraphDb, graph: HookGraph): void {
  const listened = db.db.prepare("SELECT 1 FROM edges WHERE dst=? AND type='wp:listens' LIMIT 1");
  for (const call of new Facts(db, FRAMEWORK).calls(['post', 'get', 'ajax'])) {
    if (call.receiver !== 'jQuery' && call.receiver !== '$') continue;
    for (const name of ajaxHooks(db, call)) {
      const id = entityId(FRAMEWORK, 'action', name);
      if (listened.get(id))
        graph.addEdge(call.owner, id, 'wp:fires', 0.9, {
          call_sites: [{ path: call.path, line: call.line }],
        });
    }
  }
}

/**
 * A lexical add/remove pair is evidence of a temporary registration, not a
 * claim that both calls execute on every runtime path.
 */
function markScopePairs(raw: GraphDb['db'], graph: HookGraph): void {
  const listens = raw.prepare("SELECT src,dst,meta FROM edges WHERE type='wp:listens'").all() as {
    src: string;
    dst: string;
    meta: string;
  }[];
  for (const edge of listens) {
    const removed = graph.edgeMeta(edge.src, edge.dst, 'wp:removes')?.registrations ?? [];
    const meta = JSON.parse(edge.meta);
    let changed = false;
    for (const registration of meta.registrations ?? []) {
      const pair = removed.find(
        (item: any) =>
          item.callback_name === registration.callback_name &&
          item.priority === registration.priority &&
          item.site.path === registration.site.path &&
          item.site.off > registration.site.off,
      );
      if (!pair) continue;
      registration.scope_pair = { kind: 'lexical_add_remove', removal_site: pair.site };
      changed = true;
    }
    if (!changed) continue;
    graph.setEdgeMeta(edge.src, edge.dst, 'wp:listens', meta);
    for (const registration of meta.registrations)
      if (registration.target_id && registration.scope_pair) copyScopePair(graph, edge.dst, registration);
  }
}

/** Repeats a scope pair on the hook's link to the handler, which stores the same registration. */
function copyScopePair(graph: HookGraph, hook: string, registration: any): void {
  const data = graph.edgeMeta(hook, registration.target_id, 'wp:dispatches');
  if (!data) return;
  for (const item of data.registrations ?? [])
    if (item.site.path === registration.site.path && item.site.off === registration.site.off)
      item.scope_pair = registration.scope_pair;
  graph.setEdgeMeta(hook, registration.target_id, 'wp:dispatches', data);
}

interface StoredHook {
  id: string;
  kind: string;
  name: string;
  pattern: boolean;
}

function storedHooks(raw: GraphDb['db']): StoredHook[] {
  const rows = raw
    .prepare(
      "SELECT id,kind,name,meta FROM entities WHERE framework='wordpress' AND kind IN ('action','filter') ORDER BY id",
    )
    .all() as { id: string; kind: string; name: string; meta: string }[];
  return rows.map(({ meta, ...hook }) => ({ ...hook, pattern: !!JSON.parse(meta).pattern }));
}

/** Links `save_post_*` with `save_post_book` when one side fires and the other listens. */
function linkPatterns(raw: GraphDb['db'], graph: HookGraph, hooks: StoredHook[]): void {
  const fires = raw.prepare("SELECT 1 FROM edges WHERE dst=? AND type='wp:fires' LIMIT 1");
  const dispatches = raw.prepare("SELECT 1 FROM edges WHERE src=? AND type='wp:dispatches' LIMIT 1");
  for (const pattern of hooks.filter((hook) => hook.pattern)) {
    const pieces = pattern.name.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const matcher = new RegExp('^' + pieces.join('.*') + '$');
    for (const concrete of hooks) {
      if (concrete.pattern || concrete.kind !== pattern.kind || !matcher.test(concrete.name)) continue;
      for (const [from, to] of [
        [pattern.id, concrete.id],
        [concrete.id, pattern.id],
      ] as const)
        if (fires.get(from) && dispatches.get(to))
          graph.addEdge(from, to, 'wp:matches', 0.7, { pattern: pattern.name });
    }
  }
}

/** A hook name nothing could read may be any stored hook of its kind: keep the list with the call. */
function listDynamicCandidates(raw: GraphDb['db'], rows: RefRow[], hooks: StoredHook[]): void {
  for (const row of rows) {
    const stored = raw.prepare('SELECT meta FROM refs WHERE id=?').get(row.id) as { meta: string };
    const meta = JSON.parse(stored.meta);
    if (!meta.dynamic_hook) continue;
    const kind = HOOK_BY_FN.get(row.name)!.kind;
    const candidates = hooks.filter((hook) => hook.kind === kind && !hook.pattern).map((hook) => hook.id);
    setRefMeta(raw, row, { ...meta, dynamic_hook: { ...meta.dynamic_hook, candidates } });
  }
}

function setRefMeta(raw: GraphDb['db'], row: RefRow, meta: unknown): void {
  raw.run('UPDATE refs SET meta=? WHERE id=?', [JSON.stringify(meta), row.id]);
}

function siteOf({ path, line, col, off }: RefRow) {
  return { path, line, col, off };
}

/** The hooks a jQuery request may fire: `admin-ajax.php` and `admin-post.php` build theirs from the `action` sent. */
function ajaxHooks(db: GraphDb, call: Call): string[] {
  const data = call.name === 'ajax' ? call.args[0]?.value?.data : call.args[1];
  const action = data?.kind === 'object' ? scriptString(db, data.value.action, call.scope) : null;
  if (!action || action.includes('*')) return [];
  return ['wp_ajax_', 'wp_ajax_nopriv_', 'admin_post_', 'admin_post_nopriv_'].map(
    (prefix) => prefix + action,
  );
}

function parseArgs(meta: string): Arg[] {
  try {
    const parsed = JSON.parse(meta) as { args?: Arg[] };
    return parsed.args ?? [];
  } catch {
    return [];
  }
}

interface HookName {
  name: string;
  confidence: number;
  isPattern: boolean;
}

/**
 * The hook a call names, or null when its text does not say.
 *
 * An interpolated hook name is a pattern, not a literal. Treating
 * `"save_post_{$type}"` as the hook `save_post_` would invent a hook and
 * attach every handler to it.
 */
function hookNameOf(arg: Arg): HookName | null {
  // Below 1 only for a `static::` constant, which a subclass may redeclare.
  if (arg.kind === 'string') return { name: arg.value, confidence: arg.confidence ?? 1.0, isPattern: false };
  const pieces = concatPieces(arg);
  let name: string;
  if (arg.kind === 'pattern') name = (arg.segments ?? [arg.prefix, '*']).join('');
  // `'prefix_' . $key`: the folded pieces are literal, the rest is a wildcard,
  // the same pattern an interpolated `"prefix_{$key}"` makes.
  else if (pieces.some((part) => part.kind === 'string' && part.value))
    name = pieces.map((part) => (part.kind === 'string' ? String(part.value ?? '') : '*')).join('');
  else return null;
  name = name.replace(/\*+/g, '*');
  return name === '*' ? null : { name, confidence: 1.0, isPattern: true };
}

function recordHook(raw: GraphDb['db'], graph: HookGraph, row: OwnedRow, args: Arg[], hook: HookCall): void {
  const nameArg = args[hook.nameArg];
  if (!nameArg) return;
  const stored = JSON.parse(row.meta);
  const named = hookNameOf(nameArg);
  if (!named) {
    graph.notes.push(
      `${row.path}:${row.line} ${row.name}: hook name is not statically known${nameArg.kind === 'const' ? ` (${nameArg.raw})` : ''}`,
    );
    const dynamic = { unresolved: true, role: hook.role, expression: nameArg, candidates: [] };
    setRefMeta(raw, row, { ...stored, dynamic_hook: dynamic });
    return;
  }
  // Refs keep their meta across incremental runs: one marked dynamic before its
  // constant was declared must not stay counted as unresolved once it folds.
  if (stored.dynamic_hook) {
    delete stored.dynamic_hook;
    setRefMeta(raw, row, stored);
  }

  const entity = graph.addEntity(hook.kind, named.name, null, { pattern: named.isPattern });
  const callbackArg = hook.callbackArg === undefined ? undefined : args[hook.callbackArg];
  if (!callbackArg) {
    graph.addEdge(row.owner, entity, `wp:${hook.role}`, named.confidence, { call_sites: [siteOf(row)] });
    return;
  }
  const priority = hook.priorityArg !== undefined ? args[hook.priorityArg] : undefined;
  const target = resolveCallback(callbackArg, row, raw);
  const registration = registrationOf(row, callbackArg, target, named, priority);
  graph.addEdge(row.owner, entity, `wp:${hook.role}`, named.confidence, {
    call_sites: [registration.site],
    registrations: [registration],
  });
  if (hook.role === 'removes') return;
  if (!target) {
    graph.notes.push(`${row.path}:${row.line} ${row.name}: callback not resolvable`);
    return;
  }
  if (target.confidence >= 0.5 && !named.isPattern && named.name.startsWith('wp_ajax_'))
    raw.run('INSERT OR IGNORE INTO entry_points VALUES(?,?)', [
      target.id,
      named.name.startsWith('wp_ajax_nopriv_') ? 'wordpress:ajax_public' : 'wordpress:ajax',
    ]);
  linkHandlers(raw, graph, entity, target, named.confidence, registration);
}

type Registration = ReturnType<typeof registrationOf>;

/**
 * Per registration, because edges between one hook and one callback merge
 * every site: a guessed receiver must not borrow a certain site's confidence.
 */
function registrationOf(
  row: RefRow,
  callback: Arg,
  target: CallbackTarget | null,
  named: HookName,
  priority: Arg | undefined,
) {
  const name = callbackNameOf(callback);
  const external = !target && callback.kind === 'string';
  const isCoreHelper = external && /^__return_(?:true|false|null|empty_array|empty_string|zero)$/.test(name);
  return {
    callback,
    callback_name: name,
    target_id: target?.id ?? null,
    target_confidence: target ? target.confidence * named.confidence : null,
    priority: priority?.kind === 'int' ? priority.value : 10,
    resolution: target ? 'local' : isCoreHelper ? 'external' : 'unresolved',
    external,
    site: siteOf(row),
  };
}

function callbackNameOf(callback: Arg): string {
  if (callback.kind === 'array') return callback.value.join('::');
  if (callback.kind === 'closure') return '{closure}';
  if (callback.kind === 'pattern' || callback.kind === 'const') return callback.raw;
  return callback.kind === 'int' ? String(callback.value) : callback.value;
}

/** The edges that make the hook graph traversable: hook -> handler. */
function linkHandlers(
  raw: GraphDb['db'],
  graph: HookGraph,
  hook: string,
  target: CallbackTarget,
  nameConfidence: number,
  registration: Registration,
): void {
  const { callback, priority, site } = registration;
  graph.addEdge(hook, target.id, 'wp:dispatches', target.confidence * nameConfidence, {
    priority,
    call_sites: [site],
    registrations: [registration],
  });
  // `[ $this, 'register_routes' ]` written in a base class runs whichever
  // class the object is: each subclass override is a handler too, at the
  // override-dispatch tier, as `$this->m()` in a base class is.
  if (callback.kind !== 'array' || !LATE_BOUND_RECEIVERS.has(String(callback.value[0]))) return;
  const confidence = Math.min(OVERRIDE_DISPATCH, target.confidence) * nameConfidence;
  for (const override of overridesOf(raw, target.id))
    graph.addEdge(hook, override, 'wp:dispatches', confidence, {
      priority,
      dispatch: 'override',
      call_sites: [site],
      registrations: [
        { ...registration, target_id: override, target_confidence: confidence, dispatch: 'override' },
      ],
    });
}

/** The pieces of a partly folded concatenation, or none. */
function concatPieces(arg: Arg): { kind: string; value?: unknown }[] {
  const concat = (arg as unknown as { concat?: unknown }).concat;
  return Array.isArray(concat) ? (concat as { kind: string; value?: unknown }[]) : [];
}

/** Receivers whose runtime class may be a subclass of the class they are written in. */
const LATE_BOUND_RECEIVERS = new Set(['$this', 'static', 'static::class']);
/** The resolver's tier for a call written against a base and landing on an override. */
const OVERRIDE_DISPATCH = 0.7;

/** Methods of descendant classes that override `methodId`, nearest first. */
function overridesOf(raw: GraphDb['db'], methodId: string): string[] {
  const rows = raw
    .prepare(
      `WITH RECURSIVE m AS (SELECT name, substr(qname, 1, length(qname) - length(name) - 2) AS owner FROM symbols WHERE id = ? AND kind = 'method'),
      down(id, depth) AS (
        SELECT c.id, 0 FROM symbols c JOIN m ON c.qname = m.owner AND c.kind IN ('class','trait','interface')
        UNION SELECT e.src, down.depth + 1 FROM down JOIN edges e ON e.dst = down.id AND e.type IN ('extends','implements') AND e.confidence >= 0.5 WHERE down.depth < 8)
    SELECT DISTINCT o.id FROM down JOIN symbols c ON c.id = down.id JOIN m JOIN symbols o ON o.qname = c.qname || '::' || m.name AND o.kind = 'method'
     WHERE down.depth > 0 AND o.id != ? ORDER BY down.depth, o.id`,
    )
    .all(methodId, methodId) as { id: string }[];
  return rows.map((row) => row.id);
}

function recordEntity(graph: HookGraph, row: OwnedRow, args: Arg[], spec: EntityCall): void {
  const nameArg = args[spec.nameArg];
  // A base class often declares the name as '' for its children to fill in.
  if (!nameArg || nameArg.kind !== 'string' || !nameArg.value) {
    if (nameArg) graph.notes.push(`${row.path}:${row.line} ${row.name}: name is not a literal`);
    return;
  }

  const meta: Record<string, unknown> = { path: row.path, line: row.line };
  for (const [index, label] of Object.entries(spec.extra ?? {})) {
    const extra = args[Number(index)];
    if (extra && (extra.kind === 'string' || extra.kind === 'int')) meta[label] = extra.value;
  }

  const entity = graph.addEntity(spec.kind, nameArg.value, row.owner, meta);
  // Below 1 only for a `static::` constant, which a subclass may redeclare.
  graph.addEdge(row.owner, entity, 'wp:registers', nameArg.confidence ?? 1.0, { call_sites: [siteOf(row)] });
}
