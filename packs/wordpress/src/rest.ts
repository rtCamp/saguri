import type { GraphDb } from '@saguri/core';
import { literal, type Call, type Facts, type Literal } from '../../support/src/facts.ts';
import { localString, loopRowsOf } from '../../support/src/php-source.ts';
import { scriptString } from '../../support/src/script-strings.ts';
import { callbackFromObject, objectArg } from './callback-arguments.ts';
import type { CallbackTarget } from './callbacks.ts';

/**
 * A route's namespace or path. A literal (or a folded constant, property or
 * concatenation) is exact; a concatenation with pieces that cannot be read is
 * a pattern, `*` standing for each unknown piece.
 */
export function routePart(
  arg: Literal | undefined,
  local?: (variable: string) => string | null,
): { text: string; pattern: boolean; confidence: number } | null {
  const exact = literal(arg);
  if (exact !== null) return { text: exact, pattern: false, confidence: arg!.confidence ?? 1 };
  // `$namespace = 'acme/v' . $version;` assigned once in the same method.
  const variable =
    arg?.kind === 'expr' && typeof arg.value === 'string' && /^\$\w+$/.test(arg.value) && local
      ? local(arg.value)
      : null;
  if (variable) return { text: variable, pattern: false, confidence: 0.95 };
  // Anything else written there (a variable, an unfolded constant, a call)
  // is one unknown piece.
  const pieces = Array.isArray(arg?.concat)
    ? arg.concat.map((part) => literal(part) ?? '*')
    : arg?.kind === 'pattern'
      ? ((arg as { segments?: string[]; prefix?: string }).segments ?? [
          String((arg as { prefix?: string }).prefix ?? ''),
          '*',
        ])
      : arg
        ? ['*']
        : null;
  const text = pieces?.join('').replace(/\*+/g, '*');
  return text ? { text, pattern: true, confidence: 1 } : null;
}

/**
 * The option sets of a route: one array of options, or a list of them (one
 * per method), as `register_rest_route` accepts both.
 */
function routeOptions(arg: Literal | undefined): Literal[] {
  if (arg?.properties && Object.keys(arg.properties).some((key) => key !== 'schema' && key !== 'args'))
    return [arg];
  const items = (arg as { items?: Literal[] } | undefined)?.items;
  return Array.isArray(items) ? items.filter((item) => item?.kind === 'array') : arg ? [arg] : [];
}

const REST_METHODS: Record<string, string[]> = {
  READABLE: ['GET'],
  CREATABLE: ['POST'],
  EDITABLE: ['POST', 'PUT', 'PATCH'],
  DELETABLE: ['DELETE'],
  ALLMETHODS: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
};
/** The HTTP methods a route option set or a request names: GET when it names none, null when they cannot be read. */
function httpMethods(arg: Literal | undefined): string[] | null {
  if (!arg) return ['GET'];
  if (arg.kind === 'array' && Array.isArray(arg.value)) {
    const each = arg.value.map(httpMethods);
    return each.includes(null) ? null : (each.flat() as string[]);
  }
  return (
    literal(arg)
      ?.toUpperCase()
      .split(/[\s,]+/) ??
    REST_METHODS[/\bWP_REST_Server::(\w+)$/.exec(String(arg.value))?.[1] ?? ''] ??
    null
  );
}

/**
 * `foreach ( $this->routes() as $route ) register_rest_route( 'acme/v1', $route['route'], $route['args'] )`:
 * one call per row of the returned list, or the call as written when it is not in such a loop.
 */
export function routeCalls(call: Call, root: string, facts: Facts): Call[] {
  const variable = /^(\$\w+)\[/.exec(String(call.args[1]?.value))?.[1];
  const rows = variable ? loopRowsOf(facts.db.db, root, call.owner, variable) : [];
  if (!rows.length) return [call];
  return rows.map((row) => ({
    ...call,
    args: call.args.map((arg) => {
      const [, from, key] = /^(\$\w+)\[\s*['"](\w+)['"]\s*\]$/.exec(String(arg.value)) ?? [];
      return from === variable ? (row.properties?.[key!] ?? arg) : arg;
    }),
  }));
}

/** The method a request's options object names; null when a spread or a variable may name it. */
function requestMethods(options: Literal | undefined): string[] | null {
  if (!options) return ['GET'];
  if (options.kind !== 'object' || Object.keys(options.value).some((key) => key.startsWith('...')))
    return null;
  return httpMethods(options.value.method);
}

/** A route with regex groups (`/acme/v1/items/(?P<id>\d+)`), each group one path segment. */
function routeGroups(path: string): RegExp | null {
  if (!path.includes('(')) return null;
  const parts = path.split(/\(\?P<\w+>[^)]*\)|\([^)]*\)/);
  return new RegExp(
    '^' + parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+') + '$',
  );
}

/** `/acme/v1/items/(?P<id>\d+)` or a `*` pattern route, as a matcher for request paths. */
function routeMatcher(route: { path: string; pattern: boolean }): RegExp | null {
  if (!route.pattern) return null;
  return new RegExp(
    '^' +
      route.path
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*') +
      '$',
  );
}

interface Route {
  path: string;
  callback: string;
  pattern: boolean;
  confidence: number;
  methods: string[] | null;
}
interface Request {
  path: string;
  owner: string;
  methods: string[] | null;
}

/** The REST routes PHP registers and the requests JavaScript sends, linked once all are known. */
export class RestRoutes {
  readonly #db: GraphDb;
  readonly #facts: Facts;
  readonly #root: string;
  readonly #routes: Route[] = [];
  readonly #requests: Request[] = [];

  constructor(facts: Facts, root: string) {
    this.#db = facts.db;
    this.#facts = facts;
    this.#root = root;
  }

  read(call: Call): void {
    if (call.name === 'register_rest_route') this.#register(call);
    else if (call.name === 'apiFetch') {
      const options = call.args[0];
      const path = options?.kind === 'object' ? scriptString(this.#db, options.value.path, call.scope) : null;
      if (path) this.#requests.push({ path, owner: call.owner, methods: requestMethods(options) });
    } else if (call.name === 'fetch' && call.receiver === null) {
      const path = scriptString(this.#db, call.args[0], call.scope)?.split('/wp-json')[1];
      if (path) this.#requests.push({ path, owner: call.owner, methods: requestMethods(call.args[1]) });
    }
  }

  /**
   * One route, one entity: the namespace and path joined, with every
   * callback and permission callback of every option set linked to it.
   */
  #register(call: Call): void {
    const facts = this.#facts;
    const site = { path: call.path, line: call.line };
    const local = (variable: string) => localString(this.#db.db, this.#root, call.owner, variable);
    const namespace = routePart(call.args[0], local),
      route = routePart(call.args[1], local);
    // A pattern needs something literal to match on: `/*/*` names nothing.
    if (!namespace || !route || !/[^/*]/.test(namespace.text + route.text)) {
      facts.notes.push(`${call.path}:${call.line} register_rest_route: route is not statically known`);
      return;
    }
    const path = `/${namespace.text.replace(/^\/+|\/+$/g, '')}/${route.text.replace(/^\/+/, '')}`;
    const pattern = namespace.pattern || route.pattern;
    const named = Math.min(namespace.confidence, route.confidence);
    const confidence = named * (pattern ? 0.7 : 1);
    const { callbacks, permissions, methods } = this.#handlers(call);
    const entity = facts.entity('rest_route', path, callbacks[0]?.id ?? null, {
      ...site,
      ...objectArg(call.args[2]),
      namespace: namespace.text,
      route: route.text,
      ...(pattern ? { pattern: true } : {}),
      ...(methods.size ? { methods: [...methods].sort() } : {}),
    });
    facts.edge(call.owner, entity, 'registers', confidence, site);
    for (const callback of callbacks) {
      facts.edge(entity, callback.id, 'dispatches', callback.confidence * confidence);
      facts.entry(callback.id, 'rest_route');
      this.#routes.push({
        path,
        callback: callback.id,
        pattern,
        confidence: named,
        methods: callback.methods,
      });
    }
    for (const permission of permissions) {
      facts.edge(entity, permission.id, 'dispatches', permission.confidence * confidence, {
        role: 'permission_callback',
      });
      facts.entry(permission.id, 'rest_route');
    }
  }

  #handlers(call: Call) {
    const callbacks: (CallbackTarget & { methods: string[] | null })[] = [];
    const permissions: CallbackTarget[] = [];
    const methods = new Set<string>();
    for (const option of routeOptions(call.args[2])) {
      const answers = httpMethods(option.properties?.methods);
      for (const name of answers ?? []) methods.add(name);
      const callback = callbackFromObject(option, 'callback', call, this.#facts);
      if (callback) callbacks.push({ ...callback, methods: answers });
      const permission = callbackFromObject(option, 'permission_callback', call, this.#facts);
      if (permission) permissions.push(permission);
    }
    return { callbacks, permissions, methods };
  }

  linkRequests(): void {
    for (const request of this.#requests)
      for (const route of this.#routes) {
        const { methods } = route;
        if (request.methods && methods && !request.methods.some((method) => methods.includes(method)))
          continue;
        const path = request.path.split('?')[0]!;
        const wildcard = path.includes('*');
        // A wildcard part of the request stands for one path segment; a route's
        // `(?P<id>\d+)` group accepts one.
        const probe = wildcard ? path.replace(/\*/g, '0') : path;
        const matcher = routeMatcher(route) ?? routeGroups(route.path);
        if (matcher ? matcher.test(probe) : probe === route.path)
          this.#facts.edge(
            request.owner,
            route.callback,
            'calls_route',
            (route.pattern || wildcard ? 0.6 : 0.95) * route.confidence,
          );
      }
  }
}
