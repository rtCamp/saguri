import type { GraphDb } from '@saguri/core';
import { Facts } from '../../support/src/facts.ts';
import { scan, type Bracket, type Scan } from '../../support/src/script-scan.ts';
import { SCRIPT, StringReader } from '../../support/src/strings.ts';
import { routeMatcher, type Route } from './routes.ts';

/** How a string is used: as the address of a request, handed to an unknown function, or not requested here. */
interface Use { at: number; known: boolean; method: string | null }

/** Helpers that build an address and hand it on. */
const BUILDS_URL = /^(?:addQueryArgs|pathJoin|join|URL|concat|sprintf|encodeURI|sameOrigin|String|trim|replace|\w*(?:Url|URL|Uri|Path))$/;
const NOT_A_REQUEST = /^(?:if|while|switch|for|includes|startsWith|endsWith|indexOf|match|test|error|warn|log|registerRoute)$/;
const VERBS: Record<string, string> = { get: 'GET', getJSON: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', delete: 'DELETE', del: 'DELETE', sendBeacon: 'POST' };
const ADDRESS_KEYS = new Set(['path', 'url', 'endpoint', 'query', 'uri']);

/** Text as a regular expression that matches exactly it. */
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The HTTP method an options object names; undefined when it names none, null when it cannot be read. */
function namedMethod(object: string): string | null | undefined {
  const written = /(?:^|[{,])\s*['"]?(?:method|type)['"]?\s*:\s*([^,}]+)/.exec(object)?.[1]?.trim();
  if (written === undefined) return /\.\.\.|(?:^|[{,])\s*method\s*[,}]/.test(object) ? null : undefined;
  const verb = /^(['"`])(\w+)\1$/.exec(written)?.[2]?.toUpperCase();
  return verb && Object.values(VERBS).includes(verb) ? verb : null;
}

/** Reads outward from a position to the request it is the address of. Null when it is only compared or logged. */
function useAt(source: string, tokens: Scan, at: number): Use | null {
  const unknown: Use = { at, known: false, method: null };
  if (/(?:[=!]==?|\bcase)\s*$/.test(source.slice(Math.max(0, at - 12), at))) return null;
  let position = at;
  for (let bracket: Bracket | null = tokens.around(at), depth = 0; bracket && depth < 8; bracket = bracket.parent, depth++) {
    const before = source.slice(Math.max(0, bracket.start - 80), bracket.start);
    if (bracket.kind === '{') {
      if (/(?:\)|=>|\b(?:else|try|do|finally))\s*$/.test(before)) return unknown;
      const key = /(?:^|[{,])\s*['"]?([\w$]+)['"]?\s*:\s*[^,]*$/.exec(tokens.level(bracket, position))?.[1];
      if (!key || !ADDRESS_KEYS.has(key)) return unknown;
      const method = namedMethod(tokens.level(bracket));
      if (method !== undefined) return { at, known: true, method };
      const outer = bracket.parent?.kind === '(' ? /([\w$]+)\s*$/.exec(source.slice(Math.max(0, bracket.parent.start - 80), bracket.parent.start))?.[1] : undefined;
      return { at, known: true, method: VERBS[outer ?? ''] ?? 'GET' };
    }
    if (bracket.kind === '(') {
      const callee = /([\w$]+)\s*$/.exec(before)?.[1];
      if (callee && NOT_A_REQUEST.test(callee)) return null;
      if (callee && VERBS[callee]) return { at, known: true, method: VERBS[callee]! };
      if (callee && /fetch$|^(?:ajax|request|axios)$/i.test(callee)) {
        const object = bracket.children.find((child) => child.kind === '{' && child.start > position);
        const method = object ? namedMethod(tokens.level(object)) : undefined;
        if (method !== undefined) return { at, known: true, method };
        // `fetch( url, options )`: the options are somewhere else.
        const rest = tokens.level(bracket).split(',').slice(1).join('').replace(/\{\}|\)|\s/g, '');
        return { at, known: true, method: rest ? null : 'GET' };
      }
      if (callee && !BUILDS_URL.test(callee)) return unknown;
    }
    position = bracket.start;
  }
  return unknown;
}

/**
 * Every place an address written at `start` is requested: where it is
 * written, or, when it is put in a variable first, where that is used.
 */
function usesOf(source: string, tokens: Scan, start: number): { uses: Use[]; variable: string | null } {
  const own = useAt(source, tokens, start);
  if (!own || own.known) return { uses: own ? [own] : [], variable: null };
  const home = tokens.around(start);
  const from = Math.max(home ? home.start + 1 : 0, start - 300);
  const variable = /(?:^|[;{}\n]|\bexport\s)\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?![=>])[^;=]*$/.exec(source.slice(from, start))?.[1] ?? null;
  if (!variable) return { uses: [own], variable };
  const uses = variableUses(source, tokens, variable, start, home?.end ?? source.length);
  return { uses: uses.length ? uses : [own], variable };
}

function variableUses(source: string, tokens: Scan, name: string, from: number, to: number): Use[] {
  const out: Use[] = [];
  const pattern = new RegExp(`(?<![\\w$.'"])${escaped(name)}(?![\\w$'"]|\\s*=[^=])`, 'g');
  pattern.lastIndex = from;
  for (let match = pattern.exec(source); match && match.index < to; match = pattern.exec(source)) {
    const inside = tokens.stringAt(match.index);
    // In a template, only as the whole address: `${ url }?page=2`.
    if (inside && !/^\s*\}[`?]/.test(source.slice(match.index + name.length, match.index + name.length + 6))) continue;
    const use = useAt(source, tokens, inside ? inside.start : match.index);
    if (use?.known) out.push(use);
  }
  return out;
}

/** The address a literal starts, `*` for each part that cannot be read, through `+` and `${ }`. */
function addressAt(source: string, start: number, end: number, reader: StringReader, path: string): string {
  const constant = (name: string) => { const values = reader.read(name, path); return values.length === 1 ? values[0]! : '*'; };
  const body = (from: number, to: number) => source.slice(from + 1, to - 1).replace(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g, (_, inner: string) => /^\s*[A-Za-z_$][\w$]*\s*$/.test(inner) ? constant(inner.trim()) : '*');
  const lead = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\+\s*$/.exec(source.slice(Math.max(0, start - 80), start))?.[1];
  let text = (lead ? constant(lead) : '') + body(start, end);
  let at = end;
  for (let i = 0; i < 8; i++) {
    const next = /^\s*\+\s*(?:(['"])((?:(?!\1)[^\\\n])*)\1|([\w$.]+(?:\([^()]*\))?))/.exec(source.slice(at, at + 200));
    if (!next) break;
    text += next[2] ?? '*';
    at += next[0].length;
  }
  return text;
}

/** Links each JavaScript request to the callback that answers it: path and HTTP method both match. */
export function linkRestRequests(facts: Facts, root: string, routes: Route[]): void {
  if (!routes.length) return;
  const reader = new StringReader(facts.db, root);
  const matchers = routes.map((route) => ({ ...route, matcher: routeMatcher(route) }));
  // The first two segments of each route: `acme/v1`.
  const namespaces = [...new Set(routes.map((route) => route.path.split('/').slice(1, 3).join('/')).filter((name) => /^[\w-]+\/[\w.-]+$/.test(name)))].sort((a, b) => b.length - a.length);
  const loose = routes.some((route) => route.pattern);
  const importers = facts.db.db.prepare(`SELECT f.path, b.local_name AS name FROM bindings b JOIN scopes c ON c.id = b.scope_id JOIN files f ON f.id = c.file_id JOIN symbols s ON s.id = b.target_symbol JOIN files t ON t.id = s.file_id
    WHERE b.kind = 'import' AND t.path = ? AND b.target_qname = ? AND f.provenance = 'first_party' ORDER BY f.path`);
  const scans = new Map<string, Scan>();
  const scanned = (path: string) => { let found = scans.get(path); if (!found) scans.set(path, found = scan(reader.source(path))); return found; };

  const link = (path: string, use: Use, address: string) => {
    const wildcard = address.includes('*');
    // A part that cannot be read stands for one path segment; a route's `(?P<id>\d+)` accepts one.
    const probe = address.replace(/\*+/g, '0');
    const source = reader.source(path);
    const line = source.slice(0, use.at).split('\n').length;
    for (const route of matchers) {
      if (!route.matcher.test(probe)) continue;
      if (use.method && route.methods && !route.methods.includes(use.method)) continue;
      const owner = facts.ownerAt(path, line);
      if (owner) facts.edge(owner, route.callback, 'calls_route', (route.pattern || wildcard ? 0.6 : use.known ? 0.95 : 0.7) * route.confidence, { path, line, ...(use.method ? { method: use.method } : {}) });
    }
  };

  for (const path of scripts(facts)) {
    const source = reader.source(path);
    if (!/['"`]/.test(source) || (!loose && !namespaces.some((name) => source.includes(name.split('/')[0]!)) && !/\bapiFetch\b/.test(source))) continue;
    const tokens = scanned(path);
    const requests: { start: number; address: string }[] = [];
    const relative: { start: number; address: string }[] = [];
    let base: string | null = null;
    for (const { start, end } of tokens.strings) {
      const text = addressAt(source, start, end, reader, path).split(/[?#]/)[0]!;
      const namespace = namespaces.find((name) => new RegExp(`(?:^|[/*])${escaped(name)}(?:/|$)`).test(text));
      if (!namespace) {
        if (loose && /^\/[\w*-]+\//.test(text)) requests.push({ start, address: text });
        else if (text) relative.push({ start, address: text });
        continue;
      }
      const address = `/${text.slice(text.search(new RegExp(`(?<![^/*])${escaped(namespace)}(?:/|$)`))).replace(/\/+$/, '')}`;
      // RTK Query: `fetchBaseQuery( { baseUrl: '/acme/v1/' } )`, then `url: 'items'`.
      if (/\bbase(?:Url|URL)\s*:[^{};]*$/.test(source.slice(Math.max(0, start - 120), start))) base = address;
      else if (address !== `/${namespace}`) requests.push({ start, address });
    }
    if (base) for (const item of relative) {
      if (/(?:\burl\s*:|\bquery\s*:\s*\([^()]*\)\s*=>)\s*$/.test(source.slice(Math.max(0, item.start - 80), item.start))) requests.push({ ...item, address: `${base}/${item.address.replace(/^\/+|\/+$/g, '')}` });
    }
    for (const { start, address } of requests) {
      if (tokens.commented(start)) continue;
      const { uses, variable } = usesOf(source, tokens, start);
      let elsewhere = false;
      for (const importer of variable ? importers.all(path, variable) as { path: string; name: string }[] : []) {
        const other = reader.source(importer.path);
        for (const use of variableUses(other, scanned(importer.path), importer.name, 0, other.length)) { link(importer.path, use, address); elsewhere = true; }
      }
      // A file that only declares the address another file requests makes no request itself.
      for (const use of uses) if (use.known || !elsewhere) link(path, use, address);
    }
  }
}

/** The app's own script files; a minified build only repeats them. */
function scripts(facts: Facts): string[] {
  return (facts.db.db.prepare("SELECT path FROM files WHERE lang IS NOT NULL AND lang <> 'php' AND provenance = 'first_party' ORDER BY path").all() as { path: string }[])
    .map((file) => file.path).filter((path) => SCRIPT.test(path) && !/\.min\.js$/.test(path));
}

/** Hooks a request reaches by the name it sends, and the parameter that sends it. */
const AJAX_HOOKS = /^(wp_ajax_nopriv_|wp_ajax_|admin_post_nopriv_|admin_post_|wc_ajax_)(.+)$/;
const ACTION_SENT = [
  /\baction['"]?\s*(?:=>|[:,])\s*['"`]([\w-]+)['"`]/g,
  /\baction=([\w-]+)/g,
  /name=\\?['"]action\\?['"]\s+value=\\?['"]([\w-]+)/g,
  /\bajax\.(?:post|send)\(\s*['"]([\w-]+)/g,
];
const ACTION_CONSTANT = /\baction['"]?\s*[:,]\s*([A-Za-z_$][\w$]*)\s*[,})\n]/g;
const WC_SENT = [/\bwc-ajax=([\w-]+)/g, /ajax\w*\(\s*(?:[\w$.]+\s*,\s*)?['"]([\w-]+)['"]/gi];

/**
 * Links requests to `admin-ajax.php`, `admin-post.php` and WooCommerce's
 * `wc-ajax` to the hook they fire, by the action name they send. Only a name
 * some handler listens for is linked.
 */
export function linkAjaxRequests(db: GraphDb, root: string = db.info.root) {
  const facts = new Facts(db, 'wordpress');
  const hooks = db.db.prepare("SELECT en.id, en.name FROM entities en WHERE en.framework = 'wordpress' AND en.kind = 'action' AND EXISTS (SELECT 1 FROM edges e WHERE e.dst = en.id AND e.type = 'wp:listens') ORDER BY en.name").all() as { id: string; name: string }[];
  const actions = new Map<string, string[]>(), wc = new Map<string, string>();
  for (const { id, name } of hooks) {
    const match = AJAX_HOOKS.exec(name);
    if (!match || name.includes('*')) continue;
    if (match[1] === 'wc_ajax_') wc.set(match[2]!, id); else actions.set(match[2]!, [...(actions.get(match[2]!) ?? []), id]);
  }
  if (!actions.size && !wc.size) return result(facts);
  const reader = new StringReader(db, root);
  const php = (db.db.prepare("SELECT path FROM files WHERE lang = 'php' AND provenance = 'first_party' ORDER BY path").all() as { path: string }[]).map((file) => file.path);
  for (const path of [...scripts(facts), ...php]) {
    const source = reader.source(path);
    if (!/action|ajax/i.test(source) || (path.endsWith('.php') && !/ajaxurl|admin-ajax|admin-post|wc-ajax/.test(source))) continue;
    const found = new Map<string, { at: number; confidence: number }>();
    const send = (ids: string[], at: number, confidence: number) => {
      const start = source.lastIndexOf('\n', at) + 1;
      if (/^\s*(?:\/\/|\/?\*|#)/.test(source.slice(start, at + 1))) return;
      const owner = facts.ownerAt(path, source.slice(0, at).split('\n').length);
      if (owner) for (const id of ids) if ((found.get(`${owner} ${id}`)?.confidence ?? 0) < confidence) found.set(`${owner} ${id}`, { at, confidence });
    };
    for (const pattern of ACTION_SENT) for (const match of source.matchAll(pattern)) send(actions.get(match[1]!) ?? [], match.index, 0.9);
    if (SCRIPT.test(path)) for (const match of source.matchAll(ACTION_CONSTANT)) for (const name of reader.read(match[1]!, path)) send(actions.get(name) ?? [], match.index, 0.9);
    for (const pattern of wc.size ? WC_SENT : []) for (const match of source.matchAll(pattern)) {
      // A helper that adds the plugin's prefix: `getAjaxURL( 'add_to_cart' )`.
      const ending = [...wc].filter(([name]) => name.endsWith(`_${match[1]}`));
      if (wc.has(match[1]!)) send([wc.get(match[1]!)!], match.index, 0.9);
      else if (ending.length === 1) send([ending[0]![1]], match.index, 0.7);
    }
    for (const [key, { at, confidence }] of found) {
      const [owner, id] = key.split(' ') as [string, string];
      facts.edge(owner, id, 'requests', confidence, { path, line: source.slice(0, at).split('\n').length });
    }
  }
  return result(facts);
}

const result = (facts: Facts) => ({ entities: facts.entities, edges: facts.edges, notes: facts.notes });
