import { literal, type Call, type Facts, type Literal } from '../../support/src/facts.ts';
import { classesOf, localString, nearestMethod, partialName } from '../../support/src/php-source.ts';
import { callable, resolveCallback, type CallbackTarget } from './hooks.ts';

export function objectArg(arg: Literal | undefined): Record<string, unknown> {
  if (arg?.properties) return Object.fromEntries(Object.entries(arg.properties).map(([key,value])=>[key,literal(value) ?? value.value]));
  if (arg?.kind === 'object') return Object.fromEntries(Object.entries(arg.value as Record<string,Literal>).map(([key,value])=>[key,literal(value) ?? value.value]));
  if (arg?.kind !== 'expr' || typeof arg.value !== 'string') return {};
  const out: Record<string, unknown> = {};
  for (const match of arg.value.matchAll(/['"]?(\w+)['"]?\s*(?:=>|:)\s*(['"])(.*?)\2/g)) out[match[1]!] = match[3];
  return out;
}

/**
 * Resolves a callback the way hook callbacks resolve -- `[$this, 'method']`
 * against the class the call is written in, `'Class::method'`, a function
 * name, or a closure -- and falls back to a plain name lookup.
 */
export function resolveTarget(arg: Literal | undefined, call: Call, facts: Facts): CallbackTarget | null {
  const shaped = callable(arg);
  if (!shaped) return null;
  const site = facts.db.db.prepare('SELECT f.id AS file_id, s.qname AS owner_qname FROM files f LEFT JOIN symbols s ON s.id = ? WHERE f.path = ?').get(call.owner, call.path) as { file_id: number; owner_qname: string | null } | undefined;
  // Below 0.5 the resolver is guessing between same-named functions: not
  // enough to mark one of them as an entry point.
  const hit = site ? resolveCallback(shaped as never, { ...site, owner: call.owner }, facts.db.db) : null;
  if (hit && hit.confidence >= 0.5) return hit;
  // `array( $handler, 'callback' )` on a local object: the class it was built from.
  const value = (shaped as Literal).value;
  if (Array.isArray(value) && value.length === 2 && /^\$\w+$/.test(String(value[0])) && value[0] !== '$this') {
    const classes = classesOf(facts.db.db, facts.db.info.root, call.owner, { kind: 'expr', value: String(value[0]) });
    const targets = [...new Set(classes.map((cls) => nearestMethod(facts.db.db, cls, String(value[1]))).filter((id): id is string => !!id))];
    if (targets.length === 1) return { id: targets[0]!, confidence: 0.85 };
  }
  const loose = facts.callback(shaped, call);
  return loose ? { id: loose, confidence: 1 } : null;
}

export function callbackFromObject(arg: Literal | undefined, key: string, call: Call, facts: Facts): CallbackTarget | null {
  const nested = arg?.properties?.[key] ?? (arg?.kind === 'object' ? arg.value?.[key] : undefined);
  if (nested) return resolveTarget(nested, call, facts);
  const value = objectArg(arg)[key];
  if (typeof value === 'string') { const id = facts.lookup(value, call.path); return id ? { id, confidence: 1 } : null; }
  const text = String(arg?.value ?? '');
  const match = text.match(new RegExp(`['"]?${key}['"]?\\s*(?:=>|:)\\s*([A-Za-z_][\\w:]*)`));
  const id = match ? facts.lookup(match[1]!,call.path) : null;
  return id ? { id, confidence: 1 } : null;
}

/** Links a call to a name held in a local variable, or to the pattern a partly built one makes. */
export function namedInPart(call: Call, arg: Literal | undefined, kind: string, edge: string, facts: Facts, root: string): void {
  const site = { path: call.path, line: call.line };
  const held = arg?.kind === 'expr' && typeof arg.value === 'string' ? localString(facts.db.db, root, call.owner, arg.value) : null;
  if (held) return facts.edge(call.owner, facts.entity(kind, held), edge, 0.95, site);
  const pattern = partialName(facts.db.db, root, call.owner, arg);
  if (pattern) facts.edge(call.owner, facts.entity(kind, pattern, null, { pattern: true }), edge, 0.7, site);
}
