import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Call, Facts } from '../../support/src/facts.ts';
import { scan } from '../../support/src/script-scan.ts';
import { objectArg } from './callbacks.ts';
import { routeMatcher, type Route } from './routes.ts';

/** A path a script requests, with its HTTP method; null when the method cannot be read. */
export interface Request { path: string; method: string | null; owner: string }

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** The HTTP method an options object names; undefined when it names none, null when it cannot be read. */
function namedMethod(object: string): string | null | undefined {
  const written = /(?:^|[{,])\s*['"]?method['"]?\s*:\s*([^,}]+)/.exec(object)?.[1]?.trim();
  if (written === undefined) return /\.\.\.|(?:^|[{,])\s*method\s*[,}]/.test(object) ? null : undefined;
  const verb = /^(['"`])(\w+)\1$/.exec(written)?.[2]?.toUpperCase();
  return verb && METHODS.includes(verb) ? verb : null;
}

/** The request an `apiFetch( { path, method } )` call makes. */
export function requestAt(call: Call, root: string): Request | null {
  // A template literal path (`/acme/v1/items/${ id }`) is a request with a wildcard part.
  const path = objectArg(call.args[0]).path;
  if (typeof path !== 'string') return null;
  let source: string;
  try { source = readFileSync(join(root, call.path), 'utf8'); } catch { return null; }
  const tokens = scan(source);
  const options = tokens.around(source.indexOf('(', call.off) + 1)?.children.find((bracket) => bracket.kind === '{');
  const method = options ? namedMethod(tokens.level(options)) : null;
  return { path: path.startsWith('`') ? path.slice(1, -1).replace(/\$\{[^}]*\}/g, '*') : path, method: method === undefined ? 'GET' : method, owner: call.owner };
}

/** Links each request to the callback that answers it: path and HTTP method both match. */
export function linkRestRequests(facts: Facts, requests: Request[], routes: Route[]): void {
  const matchers = routes.map((route) => ({ ...route, matcher: routeMatcher(route) }));
  for (const request of requests) {
    const path = request.path.split('?')[0]!;
    const wildcard = path.includes('*');
    // A wildcard part of the request stands for one path segment; a route's `(?P<id>\d+)` accepts one.
    const probe = path.replace(/\*+/g, '0');
    for (const route of matchers) {
      if (!route.matcher.test(probe)) continue;
      if (request.method && route.methods && !route.methods.includes(request.method)) continue;
      facts.edge(request.owner, route.callback, 'calls_route', (route.pattern || wildcard ? 0.6 : 0.95) * route.confidence);
    }
  }
}
