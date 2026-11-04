import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GraphDb } from '@saguri/core';
import { Facts, literal, type Call, type Literal } from '../../support/src/facts.ts';
import { runWordPressInventory } from './inventory.ts';
import { runFrontendFacts, runAssetAliases } from './frontend.ts';
import { resolveCallback, type CallbackTarget } from './hooks.ts';

const RULES: Record<string, [string, number, string]> = {
  get_option:['option',0,'reads'], get_site_option:['option',0,'reads'], add_option:['option',0,'writes'], update_option:['option',0,'writes'], delete_option:['option',0,'writes'], update_site_option:['option',0,'writes'],
  get_transient:['transient',0,'reads'], set_transient:['transient',0,'writes'], delete_transient:['transient',0,'writes'], get_site_transient:['transient',0,'reads'], set_site_transient:['transient',0,'writes'],
  get_post_meta:['meta',1,'reads'], update_post_meta:['meta',1,'writes'], add_post_meta:['meta',1,'writes'], delete_post_meta:['meta',1,'writes'], get_user_meta:['meta',1,'reads'], update_user_meta:['meta',1,'writes'], get_term_meta:['meta',1,'reads'], update_term_meta:['meta',1,'writes'], get_comment_meta:['meta',1,'reads'], update_comment_meta:['meta',1,'writes'],
  current_user_can:['capability',0,'checks'], user_can:['capability',1,'checks'], add_cap:['capability',0,'writes'], remove_cap:['capability',0,'writes'],
  wp_register_script:['script',0,'registers'], wp_enqueue_script:['script',0,'enqueues'], wp_register_style:['style',0,'registers'], wp_enqueue_style:['style',0,'enqueues'],
  add_command:['cli_command',0,'registers'], registerBlockType:['block',0,'registers'], serialize_block:['api',-1,'calls_api'],
};
function objectArg(arg: Literal | undefined): Record<string, unknown> {
  if (arg?.properties) return Object.fromEntries(Object.entries(arg.properties).map(([key,value])=>[key,literal(value) ?? value.value]));
  if (arg?.kind === 'object') return Object.fromEntries(Object.entries(arg.value as Record<string,Literal>).map(([key,value])=>[key,literal(value) ?? value.value]));
  if (arg?.kind !== 'expr' || typeof arg.value !== 'string') return {};
  const out: Record<string, unknown> = {};
  for (const match of arg.value.matchAll(/['"]?(\w+)['"]?\s*(?:=>|:)\s*(['"])(.*?)\2/g)) out[match[1]!] = match[3];
  return out;
}
/**
 * A callback argument in the shape the hook resolver reads. A callback nested
 * in an options array is stored element by element (`[{expr $this}, {string
 * get_items}]`); a top-level one is already `['$this', 'get_items']`.
 */
function callable(arg: Literal | undefined): Literal | undefined {
  if (arg?.kind !== 'array' || !Array.isArray(arg.value) || arg.value.length !== 2) return arg;
  const parts = arg.value.map((part: unknown) => typeof part === 'string' ? part : (part as Literal)?.kind === 'string' || (part as Literal)?.kind === 'expr' ? String((part as Literal & { class?: string }).class ?? (part as Literal).value) : null);
  return parts.every((part) => part !== null) ? { kind: 'array', value: parts } : arg;
}

/**
 * Resolves a callback the way hook callbacks resolve -- `[$this, 'method']`
 * against the class the call is written in, `'Class::method'`, a function
 * name, or a closure -- and falls back to a plain name lookup.
 */
function resolveTarget(arg: Literal | undefined, call: Call, facts: Facts): CallbackTarget | null {
  const shaped = callable(arg);
  if (!shaped) return null;
  const site = facts.db.db.prepare('SELECT f.id AS file_id, s.qname AS owner_qname FROM files f LEFT JOIN symbols s ON s.id = ? WHERE f.path = ?').get(call.owner, call.path) as { file_id: number; owner_qname: string | null } | undefined;
  // Below 0.5 the resolver is guessing between same-named functions: not
  // enough to mark one of them as an entry point.
  const hit = site ? resolveCallback(shaped as never, { ...site, owner: call.owner }, facts.db.db) : null;
  if (hit && hit.confidence >= 0.5) return hit;
  const loose = facts.callback(shaped, call);
  return loose ? { id: loose, confidence: 1 } : null;
}

function callbackFromObject(arg: Literal | undefined, key: string, call: Call, facts: Facts): CallbackTarget | null {
  const nested = arg?.properties?.[key] ?? (arg?.kind === 'object' ? arg.value?.[key] : undefined);
  if (nested) return resolveTarget(nested, call, facts);
  const value = objectArg(arg)[key];
  if (typeof value === 'string') { const id = facts.lookup(value, call.path); return id ? { id, confidence: 1 } : null; }
  const text = String(arg?.value ?? '');
  const match = text.match(new RegExp(`['"]?${key}['"]?\\s*(?:=>|:)\\s*([A-Za-z_][\\w:]*)`));
  const id = match ? facts.lookup(match[1]!,call.path) : null;
  return id ? { id, confidence: 1 } : null;
}

/**
 * A route's namespace or path. A literal (or a folded constant, property or
 * concatenation) is exact; a concatenation with pieces that cannot be read is
 * a pattern, `*` standing for each unknown piece.
 */
function routePart(arg: Literal | undefined): { text: string; pattern: boolean; confidence: number } | null {
  const exact = literal(arg);
  if (exact !== null) return { text: exact, pattern: false, confidence: arg!.confidence ?? 1 };
  // Anything else written there (a variable, an unfolded constant, a call)
  // is one unknown piece.
  const pieces = Array.isArray(arg?.concat) ? arg.concat.map((part) => literal(part) ?? '*')
    : arg?.kind === 'pattern' ? (arg as { segments?: string[]; prefix?: string }).segments ?? [String((arg as { prefix?: string }).prefix ?? ''), '*']
    : arg ? ['*'] : null;
  const text = pieces?.join('').replace(/\*+/g, '*');
  return text ? { text, pattern: true, confidence: 1 } : null;
}

/**
 * The option sets of a route: one array of options, or a list of them (one
 * per method), as `register_rest_route` accepts both.
 */
function routeOptions(arg: Literal | undefined): Literal[] {
  if (arg?.properties && Object.keys(arg.properties).some((key) => key !== 'schema' && key !== 'args')) return [arg];
  const items = (arg as { items?: Literal[] } | undefined)?.items;
  return Array.isArray(items) ? items.filter((item) => item?.kind === 'array') : arg ? [arg] : [];
}

/** `/acme/v1/items/(?P<id>\d+)` or a `*` pattern route, as a matcher for request paths. */
function routeMatcher(route: { path: string; pattern: boolean }): RegExp | null {
  if (!route.pattern) return null;
  return new RegExp('^' + route.path.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
}
export function runWordPressFacts(db: GraphDb, root: string = db.info.root) {
  const facts = new Facts(db,'wordpress');
  const names = [...Object.keys(RULES),'wp_remote_get','wp_remote_post','wp_remote_request','register_rest_route','apiFetch','wp_schedule_event','wp_schedule_single_event','add_shortcode','register_block_type','header','insert','update','delete','get_results','get_row','get_var','get_col','query'];
  const routes: {path:string;callback:string;pattern:boolean;confidence:number}[] = [];
  const requests: {path:string;owner:string}[] = [];
  for (const call of facts.calls(names)) {
    const site = { path:call.path, line:call.line };
    const rule = RULES[call.name];
    if (rule) {
      const [kind,index,edge] = rule;
      const name = index === -1 ? 'serialize_block' : literal(call.args[index]);
      if (name) {
        const node = facts.entity(kind,name,edge === 'registers' ? call.owner : null,site); facts.edge(call.owner,node,edge,1,site);
        if (kind === 'script' || kind === 'style') {
          const deps = call.args[2];
          for (const dep of deps?.kind === 'array' && Array.isArray(deps.value) ? deps.value : []) {
            if (typeof dep === 'string') facts.edge(node,facts.entity(kind,dep),'depends_on');
          }
        }
        if (kind === 'cli_command' && call.receiver === 'WP_CLI') { const target=resolveTarget(call.args[1],call,facts); if(target){facts.edge(node,target.id,'dispatches',target.confidence);facts.entry(target.id,'cli_command');} }
      }
    }
    if (call.receiver === '$wpdb') {
      const argument = call.args[0];
      const value = String(argument?.value ?? '');
      const prefix = value.match(/\$wpdb->(?:prefix|base_prefix)\s*\.\s*['"]([a-z0-9_]+)['"]/i);
      const sql = argument?.kind === 'string' ? value.match(/\b(?:FROM|INTO|UPDATE|TABLE)\s+[`]?([a-zA-Z0-9_]+)[`]?/i) : null;
      const name = prefix?.[1] ?? sql?.[1];
      if(name && !['capabilities','user_level','user_roles','user-settings','user-settings-time','persisted_preferences'].includes(name)) facts.edge(call.owner,facts.entity('table',name,null,{prefix:!!prefix}),['insert','update','delete','query'].includes(call.name)?'writes':'reads',prefix?0.8:1,site);
    }
    if (call.name.startsWith('wp_remote_')) {
      const headers=call.args[1]?.properties?.headers?.properties;
      for(const name of Object.keys(headers??{}))facts.edge(call.owner,facts.entity('header',name),'writes',1,site);
      const url = literal(call.args[0]); if(url) { try { const host=new URL(url).host; facts.edge(call.owner,facts.entity('api_host',host),'calls_api',1,site); } catch {} }
    }
    if (call.name === 'header') { const value=literal(call.args[0]); if(value) facts.edge(call.owner,facts.entity('header',value.split(':')[0]!),'writes',1,site); }
    if (call.name === 'register_rest_route') {
      // One route, one entity: the namespace and path joined, with every
      // callback and permission callback of every option set linked to it.
      const namespace=routePart(call.args[0]), route=routePart(call.args[1]);
      // A pattern needs something literal to match on: `/*/*` names nothing.
      const known=!!namespace && !!route && /[^/*]/.test(namespace.text+route.text);
      if(namespace && route && known){
        const path=`/${namespace.text.replace(/^\/+|\/+$/g,'')}/${route.text.replace(/^\/+/, '')}`;
        const pattern=namespace.pattern||route.pattern;
        const confidence=Math.min(namespace.confidence,route.confidence)*(pattern?0.7:1);
        const options=routeOptions(call.args[2]);
        const callbacks:CallbackTarget[]=[], permissions:CallbackTarget[]=[];
        const methods=new Set<string>();
        for(const option of options){
          const callback=callbackFromObject(option,'callback',call,facts); if(callback)callbacks.push(callback);
          const permission=callbackFromObject(option,'permission_callback',call,facts); if(permission)permissions.push(permission);
          const method=literal(option.properties?.methods); if(method)for(const name of method.split(/[\s,]+/))if(name)methods.add(name.toUpperCase());
        }
        const entity=facts.entity('rest_route',path,callbacks[0]?.id??null,{...site, ...objectArg(call.args[2]), namespace:namespace.text, route:route.text, ...(pattern?{pattern:true}:{}), ...(methods.size?{methods:[...methods].sort()}:{})});
        facts.edge(call.owner,entity,'registers',confidence,site);
        for(const callback of callbacks){facts.edge(entity,callback.id,'dispatches',callback.confidence*confidence);facts.entry(callback.id,'rest_route');routes.push({path,callback:callback.id,pattern,confidence:Math.min(namespace.confidence,route.confidence)});}
        for(const permission of permissions){facts.edge(entity,permission.id,'dispatches',permission.confidence*confidence,{role:'permission_callback'});facts.entry(permission.id,'rest_route');}
      } else facts.notes.push(`${call.path}:${call.line} register_rest_route: route is not statically known`);
    }
    if(call.name==='apiFetch') {const path=objectArg(call.args[0]).path;if(typeof path==='string')requests.push({path,owner:call.owner});}
    if(call.name==='add_shortcode'){const target=resolveTarget(call.args[1],call,facts);if(target){facts.entry(target.id,'shortcode');facts.edge(facts.entity('shortcode',literal(call.args[0])??call.path),target.id,'dispatches',target.confidence);}}
    if(call.name==='register_block_type'){const target=callbackFromObject(call.args[1],'render_callback',call,facts);if(target)facts.entry(target.id,'block_render');}
    if(call.name==='wp_schedule_event'||call.name==='wp_schedule_single_event'){
      const name=literal(call.args[call.name==='wp_schedule_event'?2:1]);if(name){const hook=facts.entity('action',name);facts.edge(call.owner,hook,'schedules',1,site);}
    }
  }
  for(const request of requests)for(const route of routes){
    const path=request.path.split('?')[0]!;
    const matcher=routeMatcher(route);
    if(matcher?matcher.test(path):path===route.path)facts.edge(request.owner,route.callback,'calls_route',(route.pattern?0.6:0.95)*route.confidence);
  }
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
