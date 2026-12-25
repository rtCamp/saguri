import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GraphDb } from '@saguri/core';
import { Facts, literal, type Call, type Literal } from '../../support/src/facts.ts';
import { lateBoundStrings, localString, methodReturnsString, nearestMethod } from '../../support/src/php-source.ts';
import { runWordPressInventory } from './inventory.ts';
import { runFrontendFacts, runAssetAliases } from './frontend.ts';
import { callbackFromObject, namedInPart, objectArg, resolveTarget } from './callbacks.ts';
import { DATABASE_CALLS, linkTables } from './database.ts';
import { linkRestRequests } from './requests.ts';
import { Routes } from './routes.ts';
import { linkObjectMeta, OBJECT_META_CALLS } from './woocommerce.ts';

/** `get_`, `add_`, `update_` and `delete_` of each name, with the argument that holds the key. */
function family(kind: string, index: number, names: string[]): Record<string, [string, number, string]> {
  return Object.fromEntries(names.flatMap((name) => ['get', 'add', 'update', 'delete'].map((verb) => [`${verb}_${name}`, [kind, index, verb === 'get' ? 'reads' : 'writes']])));
}

const RULES: Record<string, [string, number, string]> = {
  get_option:['option',0,'reads'], get_site_option:['option',0,'reads'], add_option:['option',0,'writes'], update_option:['option',0,'writes'], delete_option:['option',0,'writes'], add_site_option:['option',0,'writes'], update_site_option:['option',0,'writes'], delete_site_option:['option',0,'writes'],
  ...family('option', 1, ['blog_option', 'network_option']),
  get_theme_mod:['theme_mod',0,'reads'], set_theme_mod:['theme_mod',0,'writes'], remove_theme_mod:['theme_mod',0,'writes'],
  get_transient:['transient',0,'reads'], set_transient:['transient',0,'writes'], delete_transient:['transient',0,'writes'], get_site_transient:['transient',0,'reads'], set_site_transient:['transient',0,'writes'], delete_site_transient:['transient',0,'writes'],
  ...family('meta', 1, ['post_meta', 'user_meta', 'term_meta', 'comment_meta', 'site_meta']), ...family('meta', 2, ['metadata']), metadata_exists:['meta',2,'reads'],
  get_user_option:['meta',0,'reads'], update_user_option:['meta',1,'writes'], delete_user_option:['meta',1,'writes'],
  current_user_can:['capability',0,'checks'], user_can:['capability',1,'checks'], add_cap:['capability',0,'writes'], remove_cap:['capability',0,'writes'],
  wp_register_script:['script',0,'registers'], wp_enqueue_script:['script',0,'enqueues'], wp_register_style:['style',0,'registers'], wp_enqueue_style:['style',0,'enqueues'],
  add_command:['cli_command',0,'registers'], registerBlockType:['block',0,'registers'], serialize_block:['api',-1,'calls_api'], wp_get_ability:['ability',0,'reads'],
};
/** Names of stored data, which often end with an ID: `acme_report_7`. */
const STORED = new Set(['option', 'theme_mod', 'transient', 'meta']);

/**
 * `WP_CLI::add_command( 'tool', 'Tool_Command' )` with a class: WP-CLI makes
 * each public method a subcommand, `wp tool list-providers` for
 * `list_providers()` or the name its `@subcommand` tag gives. One entity per
 * subcommand, dispatching to its method.
 */
function classSubcommands(facts: Facts, command: string, classId: string, site: { path: string; line: number }): void {
  const raw = facts.db.db;
  const cls = raw.prepare("SELECT qname FROM symbols WHERE id = ? AND kind = 'class'").get(classId) as { qname: string } | undefined;
  if (!cls) return;
  const methods = raw.prepare(`SELECT id, name, doc, meta FROM symbols WHERE kind = 'method' AND substr(qname, 1, ?) = ? AND instr(substr(qname, ?), '::') = 0 ORDER BY line_start`)
    .all(cls.qname.length + 2, `${cls.qname}::`, cls.qname.length + 3) as { id: string; name: string; doc: string | null; meta: string }[];
  for (const method of methods) {
    // WP-CLI's rule: public, non-static, not a magic `__` method (its CommandFactory).
    if (method.name.startsWith('__') || /"visibility":"(?:private|protected)"/.test(method.meta) || /"static":true/.test(method.meta)) continue;
    const tagged = /@subcommand\s+([\w-]+)/.exec(method.doc ?? '')?.[1];
    const sub = tagged ?? method.name.replace(/_/g, '-');
    const node = facts.entity('cli_command', `${command} ${sub}`, method.id, site);
    facts.edge(node, method.id, 'dispatches', 0.9);
    facts.entry(method.id, 'cli_command');
  }
}

/** Functions that schedule an action hook to run later, by the argument holding the hook name. */
const SCHEDULERS: Record<string, number> = {
  wp_schedule_event: 2, wp_schedule_single_event: 1,
  as_schedule_single_action: 1, as_schedule_recurring_action: 2, as_schedule_cron_action: 2, as_enqueue_async_action: 0,
};

/** Functions that cancel a scheduled hook, or look one up, by the argument holding its name. */
const SCHEDULED: Record<string, [number, string]> = {
  wp_clear_scheduled_hook: [0, 'unschedules'], wp_unschedule_hook: [0, 'unschedules'], wp_unschedule_event: [1, 'unschedules'],
  as_unschedule_action: [0, 'unschedules'], as_unschedule_all_actions: [0, 'unschedules'],
  wp_next_scheduled: [0, 'checks'], wp_get_scheduled_event: [0, 'checks'], as_next_scheduled_action: [0, 'checks'], as_has_scheduled_action: [0, 'checks'],
};

/** Functions that send an HTTP request to the URL in their first argument. */
const REMOTE = ['wp_remote_get', 'wp_remote_post', 'wp_remote_head', 'wp_remote_request', 'wp_safe_remote_get', 'wp_safe_remote_post', 'wp_safe_remote_head', 'wp_safe_remote_request', 'vip_safe_wp_remote_get'];

/** Admin menu pages: the argument positions of the page slug and the render callback. */
const ADMIN_PAGES: Record<string, { slug: number; callback: number }> = {
  add_menu_page: { slug: 3, callback: 4 },
  add_submenu_page: { slug: 4, callback: 5 },
  ...Object.fromEntries(['add_options_page', 'add_management_page', 'add_theme_page', 'add_plugins_page', 'add_users_page', 'add_dashboard_page',
    'add_posts_page', 'add_pages_page', 'add_media_page', 'add_links_page', 'add_comments_page'].map((name) => [name, { slug: 3, callback: 4 }])),
};

/**
 * `add_menu_page( ..., 'my-slug', 'render_my_page' )` and its siblings: an
 * admin page entity named by its slug, dispatching to the callback that
 * renders it. A page with no resolvable callback is still recorded.
 */
function adminPage(call: Call, at: { slug: number; callback: number }, facts: Facts, root: string): void {
  const slugArg = call.args[at.slug];
  const slug = literal(slugArg) ?? (slugArg?.kind === 'expr' && typeof slugArg.value === 'string' ? localString(facts.db.db, root, call.owner, slugArg.value) : null);
  if (!slug) return;
  const page = facts.entity('admin_page', slug, call.owner, { path: call.path, line: call.line });
  facts.edge(call.owner, page, 'registers', 1, { path: call.path, line: call.line });
  const target = resolveTarget(call.args[at.callback], call, facts);
  if (target) { facts.edge(page, target.id, 'dispatches', target.confidence, { role: 'render' }); facts.entry(target.id, 'admin_page'); }
}

/** `WP_CLI` and `\WP_CLI` are the same class. */
const isWpCli = (receiver: string | null) => receiver?.replace(/^\\/, '') === 'WP_CLI';

/**
 * `WP_CLI::add_command( "prefix {$name}", $command['callback'] )` over a table
 * the registrar builds from a class list:
 * `$carry[ $class::get_name() ] = [ 'callback' => [ $class, 'run' ] ]` for
 * each `X::class` its file lists. Each listed class whose name method returns
 * a literal gives one command, handled by its own callback method. Read from
 * the registrar's source rather than followed through the data flow, so the
 * edges are at 0.6 and the entity is marked `inferred`.
 */
function listedCommands(call: Call, facts: Facts, root: string): void {
  const segments = (call.args[0] as { kind?: string; segments?: string[] } | undefined)?.segments;
  if (call.args[0]?.kind !== 'pattern' || !segments || segments.length !== 2 || segments[1] !== '*') return;
  const callback = /^\$\w+\[\s*['"](\w+)['"]\s*\]$/.exec(String(call.args[1]?.value ?? ''));
  if (!callback) return;
  const raw = facts.db.db;
  const owner = raw.prepare('SELECT qname, name FROM symbols WHERE id = ?').get(call.owner) as { qname: string; name: string } | undefined;
  if (!owner?.qname.endsWith(`::${owner.name}`)) return;
  const ownerClass = owner.qname.slice(0, -owner.name.length - 2);
  const namespace = ownerClass.includes('\\') ? ownerClass.slice(0, ownerClass.lastIndexOf('\\')) : '';
  let source: string;
  try { source = readFileSync(join(root, call.path), 'utf8'); } catch { return; }
  // `[ $class::get_name() ] = [` names the variable and the name method.
  const keyed = /\[\s*\$(\w+)::(\w+)\(\s*\)\s*\]\s*=\s*(?:\[|array\s*\()/.exec(source);
  if (!keyed) return;
  const variable = keyed[1]!, nameMethod = keyed[2]!;
  // `'callback' => [ $class, 'run' ]` names the handler method.
  const handler = new RegExp(`['"]${callback[1]}['"]\\s*=>\\s*(?:\\[|array\\s*\\()\\s*\\$${variable}\\s*,\\s*['"](\\w+)['"]`).exec(source);
  if (!handler) return;
  const findClass = raw.prepare("SELECT qname FROM symbols WHERE name = ? AND kind = 'class'");
  for (const match of source.matchAll(/([A-Za-z_\\][\w\\]*)::class\b/g)) {
    const written = match[1]!.replace(/^\\/, '');
    const candidates = findClass.all(written.split('\\').pop()!) as { qname: string }[];
    const listed = candidates.find((c) => c.qname === written || c.qname === `${namespace}\\${written}`)
      ?? (candidates.length === 1 && candidates[0]!.qname.endsWith(written) ? candidates[0] : undefined);
    if (!listed) continue;
    const nameId = nearestMethod(raw, listed.qname, nameMethod);
    const suffix = nameId ? methodReturnsString(raw, root, nameId) : null;
    const target = nearestMethod(raw, listed.qname, handler[1]!);
    if (suffix === null || !target) continue;
    const node = facts.entity('cli_command', `${segments[0]}${suffix}`, call.owner, { path: call.path, line: call.line, inferred: true });
    facts.edge(call.owner, node, 'registers', 0.6, { path: call.path, line: call.line });
    facts.edge(node, target, 'dispatches', 0.6, { inferred: true });
    facts.entry(target, 'cli_command');
  }
}

/**
 * `foreach ( self::STATIC_BLOCKS as $block ) { register_block_type( $dir . $block ) }`:
 * the blocks a loop over a constant list of directory names registers. Each
 * string in the list that names a directory holding a block.json gives that
 * block's name (a `src/` copy preferred over a build copy). Read from the
 * registering method's and class's source, so the edge is at 0.7.
 */
function listedBlockDirectories(call: Call, facts: Facts, root: string): string[] {
  const raw = facts.db.db;
  const owner = raw.prepare('SELECT line_start, line_end FROM symbols WHERE id = ?').get(call.owner) as { line_start: number; line_end: number } | undefined;
  let file: string;
  try { file = readFileSync(join(root, call.path), 'utf8'); } catch { return []; }
  const body = owner ? file.split('\n').slice(owner.line_start - 1, owner.line_end).join('\n') : file;
  const loop = /foreach\s*\(\s*(?:self|static)::(\w+)\s+as\s+\$\w+\s*\)/.exec(body);
  if (!loop) return [];
  const list = new RegExp(`const\\s+${loop[1]}\\s*=\\s*(?:\\[|array\\s*\\()([\\s\\S]*?)(?:\\]|\\))\\s*;`).exec(file);
  if (!list) return [];
  const directories = [...list[1]!.matchAll(/(['"])([\w.-]+)\1/g)].map((m) => m[2]!);
  const manifests = facts.files('*block.json').map((f) => f.path);
  const names: string[] = [];
  for (const directory of directories) {
    const found = manifests.filter((path) => path.endsWith(`/${directory}/block.json`)).sort((a, b) => Number(!a.startsWith('src/')) - Number(!b.startsWith('src/')))[0];
    if (!found) continue;
    try { const name = JSON.parse(readFileSync(join(root, found), 'utf8')).name; if (typeof name === 'string') names.push(name); } catch { /* unreadable manifest */ }
  }
  return names;
}

export function runWordPressFacts(db: GraphDb, root: string = db.info.root) {
  const facts = new Facts(db,'wordpress');
  const names = [...Object.keys(RULES),'add_setting',...Object.keys(ADMIN_PAGES),...REMOTE,...Object.keys(SCHEDULED),'register_rest_route',...Object.keys(SCHEDULERS),'add_shortcode','register_block_type','header',...DATABASE_CALLS,...OBJECT_META_CALLS];
  const routes = new Routes(facts, root);
  for (const call of facts.calls(names)) {
    const site = { path:call.path, line:call.line };
    // `$wp_customize->add_setting( 'name', [ 'type' => 'theme_mod', 'sanitize_callback' => ... ] )`:
    // a Customizer setting, stored as a theme mod unless its type says option.
    if (call.name === 'add_setting' && /customiz|manager/i.test(call.receiver ?? '')) {
      const name = literal(call.args[0]);
      if (name) {
        const kind = objectArg(call.args[1]).type === 'option' ? 'option' : 'theme_mod';
        const node = facts.entity(kind, name, call.owner, { ...site, customizer: true });
        facts.edge(call.owner, node, 'registers', 1, site);
        for (const key of ['sanitize_callback', 'sanitize_js_callback', 'validate_callback']) {
          const target = callbackFromObject(call.args[1], key, call, facts);
          if (target) facts.edge(node, target.id, 'dispatches', target.confidence, { ...site, role: key });
        }
      }
      continue;
    }
    const rule = RULES[call.name];
    if (rule) {
      const [kind,index,edge] = rule;
      const name = index === -1 ? 'serialize_block' : literal(call.args[index]);
      if (!name && STORED.has(kind)) namedInPart(call, call.args[index], kind, edge, facts, root);
      if (name) {
        const node = facts.entity(kind,name,edge === 'registers' ? call.owner : null,site); facts.edge(call.owner,node,edge,1,site);
        if (kind === 'script' || kind === 'style') {
          const deps = call.args[2];
          for (const dep of deps?.kind === 'array' && Array.isArray(deps.value) ? deps.value : []) {
            if (typeof dep === 'string') facts.edge(node,facts.entity(kind,dep),'depends_on');
          }
        }
        if (kind === 'cli_command' && isWpCli(call.receiver)) { const target=resolveTarget(call.args[1],call,facts); if(target){facts.edge(node,target.id,'dispatches',target.confidence);facts.entry(target.id,'cli_command');classSubcommands(facts,name,target.id,site);} }
      }
    }
    if (call.name === 'add_command' && isWpCli(call.receiver) && !literal(call.args[0])) listedCommands(call, facts, root);
    if (ADMIN_PAGES[call.name] && call.receiver === null) adminPage(call, ADMIN_PAGES[call.name]!, facts, root);
    if (DATABASE_CALLS.includes(call.name)) linkTables(call, facts, root);
    if (OBJECT_META_CALLS.includes(call.name)) linkObjectMeta(call, facts, root);
    if (REMOTE.includes(call.name)) {
      const headers=call.args[1]?.properties?.headers?.properties;
      for(const name of Object.keys(headers??{}))facts.edge(call.owner,facts.entity('header',name),'writes',1,site);
      const url = literal(call.args[0]); if(url) { try { const host=new URL(url).host; facts.edge(call.owner,facts.entity('api_host',host),'calls_api',1,site); } catch {} }
    }
    if (call.name === 'header') { const value=literal(call.args[0]); if(value) facts.edge(call.owner,facts.entity('header',value.split(':')[0]!),'writes',1,site); }
    if (call.name === 'register_rest_route') routes.add(call);
    if(call.name==='add_shortcode'){
      const target=resolveTarget(call.args[1],call,facts);
      if(target){
        facts.entry(target.id,'shortcode');
        const tag=literal(call.args[0]);
        // `add_shortcode( static::get_tag(), ... )` in a base class: one tag per subclass.
        const tags=tag?[{value:tag,confidence:1}]:lateBoundStrings(facts.db.db,root,call.owner,call.args[0]);
        if(tags.length)for(const {value,confidence} of tags)facts.edge(facts.entity('shortcode',value,null,site),target.id,'dispatches',target.confidence*confidence);
        else facts.notes.push(`${call.path}:${call.line} add_shortcode: tag is not statically known`);
      }
    }
    if(call.name==='register_block_type'){
      const target=callbackFromObject(call.args[1],'render_callback',call,facts);if(target)facts.entry(target.id,'block_render');
      if(!literal(call.args[0]))for(const name of listedBlockDirectories(call,facts,root))facts.edge(call.owner,facts.entity('block',name),'registers',0.7,site);
    }
    // WP-Cron and Action Scheduler: each schedules an action hook, by the argument holding its name.
    const scheduled=SCHEDULERS[call.name];
    if(scheduled!==undefined && call.receiver===null){
      const name=literal(call.args[scheduled]);if(name){const hook=facts.entity('action',name);facts.edge(call.owner,hook,'schedules',1,site);}
    }
    const cancelled = call.receiver === null ? SCHEDULED[call.name] : undefined;
    const cancelledHook = cancelled ? literal(call.args[cancelled[0]]) : null;
    if (cancelled && cancelledHook) facts.edge(call.owner, facts.entity('action', cancelledHook), cancelled[1], 1, site);
  }
  linkRestRequests(facts,root,routes.all);
  db.db.run("DELETE FROM aliases WHERE kind='wordpress:build'");
  runFrontendFacts(facts,root);
  for(const file of facts.files('*block.json')) {
    try {const data=JSON.parse(readFileSync(join(root,file.path),'utf8'));if(typeof data.name!=='string')continue;const node=facts.entity('block',data.name,null,{...data,path:file.path});for(const key of ['editorScript','script','viewScript','viewScriptModule','style','viewStyle'])for(const handle of [data[key]].flat()){if(typeof handle==='string'&&!handle.startsWith('file:'))facts.edge(node,facts.entity(key.toLowerCase().includes('style')?'style':'script',handle),'depends_on');}}catch(error){facts.notes.push(`${file.path}: ${(error as Error).message}`);}
  }
  runAssetAliases(facts,root);
  for(const file of facts.files('*theme.json')){try{facts.entity('theme_config',file.path,null,JSON.parse(readFileSync(join(root,file.path),'utf8')));}catch{facts.notes.push(`${file.path}: invalid JSON`);}}
  for(const file of facts.files('*.php')){const name=file.path.split('/').at(-1)!;if(/^(?:index|single|archive|page|home|front-page|search|404|category|taxonomy|author|date)(?:-[\w-]+)?\.php$/.test(name))facts.entity('template',name,null,{path:file.path,condition:'runtime query and active theme'});}
  for(const row of db.db.prepare("SELECT DISTINCT b.source_module FROM bindings b WHERE b.source_module LIKE '@wordpress/%'").all() as {source_module:string}[])facts.entity('script',`wp-${row.source_module.slice('@wordpress/'.length)}`);
  const inventory = runWordPressInventory(db,root);
  return {entities:facts.entities+inventory.entities,edges:facts.edges+inventory.edges,notes:[...facts.notes,...inventory.notes]};
}
