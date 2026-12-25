import { literal, type Call, type Facts, type Literal } from '../../support/src/facts.ts';
import { bodyOf, familyMethods, localString } from '../../support/src/php-source.ts';
import { callbackFromObject, objectArg } from './callbacks.ts';
import type { CallbackTarget } from './hooks.ts';

/** One callback of a route, with the HTTP methods it answers; null when they cannot be read. */
export interface Route { path: string; callback: string; pattern: boolean; confidence: number; methods: string[] | null }

/**
 * A route's namespace or path. A literal (or a folded constant, property or
 * concatenation) is exact; a concatenation with pieces that cannot be read is
 * a pattern, `*` standing for each unknown piece.
 */
function routePart(arg: Literal | undefined, local?: (variable: string) => string | null): { text: string; pattern: boolean; confidence: number } | null {
  const exact = literal(arg);
  if (exact !== null) return { text: exact, pattern: false, confidence: arg!.confidence ?? 1 };
  // `$namespace = 'acme/v' . $version;` assigned once in the same method.
  const variable = arg?.kind === 'expr' && typeof arg.value === 'string' && /^\$\w+$/.test(arg.value) && local ? local(arg.value) : null;
  if (variable) return { text: variable, pattern: false, confidence: 0.95 };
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

/** `WP_REST_Server` constants, by the methods they stand for. */
const METHOD_CONSTANTS: Record<string, string[]> = {
  READABLE: ['GET'], CREATABLE: ['POST'], EDITABLE: ['POST', 'PUT', 'PATCH'], DELETABLE: ['DELETE'],
  ALLMETHODS: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
};

/** The HTTP methods an option set answers: GET when it names none, null when it names them another way. */
function methodsOf(option: Literal, facts: Facts): string[] | null {
  const written = option.properties?.methods;
  if (!written) return option.properties ? ['GET'] : null;
  const read = (arg: Literal | undefined): string[] | null => {
    const text = arg ? literal(facts.constants.foldOne(arg)) : null;
    if (text !== null) return text.split(/[\s,|]+/).filter(Boolean).map((name) => name.toUpperCase());
    return METHOD_CONSTANTS[/\bWP_REST_Server::(\w+)$/.exec(String(arg?.value ?? '').trim())?.[1] ?? ''] ?? null;
  };
  if (written.kind !== 'array' || !Array.isArray(written.value)) return read(written);
  const each = (written.value as Literal[]).map(read);
  return each.every((names) => names !== null) ? each.flat() as string[] : null;
}

/**
 * The calls a loop makes when it registers rows built elsewhere:
 * `foreach ( $this->get_routes() as $route ) register_rest_route( $route['namespace'], ... )`.
 * One call per row, written where the row is, so `$this` in its callbacks is
 * the class that declares it. Empty when the arguments do not come from a row.
 */
function rowCalls(call: Call, facts: Facts, root: string): Call[] {
  const names = new Set(call.args.slice(0, 3).flatMap((arg) => /^\$(\w+)/.exec(String(arg?.value ?? ''))?.[1] ?? []));
  names.delete('this');
  if (!names.size) return [];
  const raw = facts.db.db;
  const body = bodyOf(raw, root, call.owner);
  const loop = [...(body?.matchAll(/\bas\s+(?:\$(\w+)\s*=>\s*)?\$(\w+)\s*\)/g) ?? [])].find((m) => names.has(m[2]!) || names.has(m[1] ?? ''));
  if (!body || !loop) return [];
  const [, keyName, rowName] = loop;
  const fill = (arg: Literal | undefined, row: Literal & { key?: Literal }): Literal | undefined => {
    const text = String(arg?.value ?? '').trim();
    if (arg?.kind === 'expr') {
      if (keyName && text === `$${keyName}`) return row.key;
      if (text === `$${rowName}`) return row;
      const member = new RegExp(`^\\$${rowName}\\[\\s*['"](\\w+)['"]\\s*\\]$`).exec(text);
      if (member) return row.properties?.[member[1]!];
    }
    return Array.isArray(arg?.concat) ? { ...arg, concat: arg.concat.map((part) => fill(part, row) ?? part) } : arg;
  };
  const called = [...body.matchAll(/(?:\$this->|\bstatic::|\bself::)(\w+)\s*\(/g)].map((m) => m[1]!);
  const out: Call[] = [];
  for (const method of [call.owner, ...familyMethods(raw, call.owner, called)]) {
    const found = raw.prepare("SELECT f.path, json_extract(s.meta, '$.callbackRows') AS rows FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?").get(method) as { path: string; rows: string | null } | undefined;
    for (const row of found?.rows ? JSON.parse(found.rows) as (Literal & { key?: Literal })[] : []) {
      const args = call.args.slice(0, 3).map((arg) => fill(arg, row));
      if (!args[0] || !args[1] || !args[2]) continue;
      out.push({ ...call, owner: method, path: found!.path, line: row.line ?? call.line, args: args.map((arg) => facts.constants.foldOne(arg!)) });
    }
  }
  return out;
}

/** Every callback of every `register_rest_route` call, one entity per route. */
export class Routes {
  readonly all: Route[] = [];
  readonly #facts: Facts;
  readonly #root: string;
  readonly #methods = new Map<string, Set<string>>();
  constructor(facts: Facts, root: string) { this.#facts = facts; this.#root = root; }

  add(call: Call): void {
    const rows = literal(call.args[1]) === null ? rowCalls(call, this.#facts, this.#root) : [];
    if (!rows.length) return this.#register(call, 1);
    for (const row of rows) this.#register(row, 0.95);
  }

  /** The namespace and path joined, with every callback and permission callback of every option set linked to it. */
  #register(call: Call, certainty: number): void {
    const facts = this.#facts, site = { path: call.path, line: call.line };
    const local = (variable: string) => localString(facts.db.db, this.#root, call.owner, variable);
    const namespace = routePart(call.args[0], local), route = routePart(call.args[1], local);
    // A pattern needs something literal to match on: `/*/*` names nothing.
    if (!namespace || !route || !/[^/*]/.test(namespace.text + route.text)) {
      facts.notes.push(`${call.path}:${call.line} register_rest_route: route is not statically known`);
      return;
    }
    const path = `/${namespace.text.replace(/^\/+|\/+$/g, '')}/${route.text.replace(/^\/+/, '')}`;
    const pattern = namespace.pattern || route.pattern;
    const written = Math.min(namespace.confidence, route.confidence) * certainty;
    const confidence = written * (pattern ? 0.7 : 1);
    const methods = this.#methods.get(path) ?? new Set<string>();
    this.#methods.set(path, methods);
    const callbacks: CallbackTarget[] = [], permissions: CallbackTarget[] = [];
    for (const option of routeOptions(call.args[2])) {
      const answers = methodsOf(option, facts);
      for (const name of answers ?? []) methods.add(name);
      const permission = callbackFromObject(option, 'permission_callback', call, facts);
      if (permission) permissions.push(permission);
      const callback = callbackFromObject(option, 'callback', call, facts);
      if (!callback) continue;
      callbacks.push(callback);
      this.all.push({ path, callback: callback.id, pattern, confidence: written, methods: answers });
    }
    const entity = facts.entity('rest_route', path, callbacks[0]?.id ?? null, { ...site, ...objectArg(call.args[2]), namespace: namespace.text, route: route.text, ...(pattern ? { pattern: true } : {}), methods: [...methods].sort() });
    facts.edge(call.owner, entity, 'registers', confidence, site);
    for (const callback of callbacks) { facts.edge(entity, callback.id, 'dispatches', callback.confidence * confidence); facts.entry(callback.id, 'rest_route'); }
    for (const permission of permissions) { facts.edge(entity, permission.id, 'dispatches', permission.confidence * confidence, { role: 'permission_callback' }); facts.entry(permission.id, 'rest_route'); }
  }
}

/** `/acme/v1/items/(?P<id>\d+)` or a `*` pattern route, as a matcher for request paths; each group is one path segment. */
export function routeMatcher(route: { path: string; pattern: boolean }): RegExp {
  let source = '', depth = 0;
  for (let i = 0; i < route.path.length; i++) {
    const char = route.path[i]!;
    if (char === '\\') { if (!depth) source += `\\${route.path[i + 1] ?? ''}`; i++; continue; }
    if (char === '(' && depth++ === 0) source += '[^/]+';
    else if (char === ')' && depth) depth--;
    else if (!depth && char !== '(') source += route.pattern && char === '*' ? '.*' : char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source.replace(/\/+$/, '')}/?$`);
}
