import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GraphDb } from '@saguri/core';
import type { Facts } from '../../support/src/facts.ts';

interface Directive {
  attribute: string;
  expression: string;
  line: number;
}
/** What one function, method or template file writes. */
interface Written {
  namespaces: Set<string>;
  directives: Directive[];
}

/**
 * PHP that emits Interactivity API directives, linked to the store they bind.
 *
 * Markup carries the binding: `data-wp-interactive="ns"` (or the JSON form
 * `{ "namespace": "ns" }`) names the store, and `data-wp-on--click="actions.play"`
 * names one of its members. In PHP it is written as HTML in a template or as
 * strings handed to `WP_HTML_Tag_Processor::set_attribute()`. Each function,
 * method or template file that writes a directive gets a `binds` edge to its
 * store: the namespace it writes, else the one its file writes, else the one
 * store whose script defines the member the directive names. This is what
 * answers "which PHP wires this store", which no call edge can.
 */
export function bindDirectives(facts: Facts, root: string): void {
  const members = storeMembers(facts.db.db);
  const ownerAt = ownerLookup(facts.db.db);
  for (const { path } of facts.files('*.php')) {
    let source: string;
    try {
      source = readFileSync(join(root, path), 'utf8');
    } catch {
      continue;
    }
    if (!source.includes('data-wp-')) continue;
    const written = directivesByOwner(source, (line) => ownerAt(path, line));
    const fileNamespaces = new Set([...written.values()].flatMap(({ namespaces }) => [...namespaces]));
    for (const [owner, entry] of written) {
      const { stores, confidence } = boundStores(entry, fileNamespaces, members);
      for (const store of stores)
        facts.edge(owner, facts.entity('interactive_store', store), 'binds', confidence, {
          directives: entry.directives.slice(0, 10),
          path,
        });
    }
  }
}

/** Store -> member names: the functions and methods its registering file declares. */
function storeMembers(raw: GraphDb['db']): Map<string, Set<string>> {
  const stores = raw
    .prepare(
      `SELECT DISTINCT n.name store, f.id file_id FROM edges e JOIN entities n ON n.id = e.dst AND n.kind = 'interactive_store'
      JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id WHERE e.type = 'wordpress:registers'`,
    )
    .all() as { store: string; file_id: number }[];
  const memberRows = raw.prepare(
    "SELECT name FROM symbols WHERE file_id = ? AND kind IN ('function','method','property','variable')",
  );
  const members = new Map<string, Set<string>>();
  for (const { store, file_id } of stores) {
    const set = members.get(store) ?? new Set<string>();
    for (const row of memberRows.all(file_id) as { name: string }[]) set.add(row.name);
    members.set(store, set);
  }
  return members;
}

/** Finds the function or method around a line, or else the file itself. */
function ownerLookup(raw: GraphDb['db']): (path: string, line: number) => string | undefined {
  const enclosing =
    raw.prepare(`SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.kind IN ('function','method') AND s.line_start <= ? AND s.line_end >= ?
      ORDER BY s.line_end - s.line_start LIMIT 1`);
  const fileSymbol = raw.prepare(
    "SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.kind = 'file' LIMIT 1",
  );
  return (path, line) =>
    ((enclosing.get(path, line, line) ?? fileSymbol.get(path)) as { id: string } | undefined)?.id;
}

function directivesByOwner(source: string, ownerAt: (line: number) => string | undefined) {
  const written = new Map<string, Written>();
  for (const match of source.matchAll(/(data-wp-[\w:-]+)['"]?\s*(?:,|=>|=)\s*(['"])(.*?)\2/g)) {
    const attribute = match[1]!,
      expression = match[3]!;
    const line = source.slice(0, match.index).split('\n').length;
    const owner = ownerAt(line);
    if (!owner) continue;
    const entry = written.get(owner) ?? { namespaces: new Set<string>(), directives: [] };
    if (attribute === 'data-wp-interactive') {
      const namespace = namespaceIn(expression.trim());
      if (namespace) entry.namespaces.add(namespace);
    } else entry.directives.push({ attribute, expression, line });
    written.set(owner, entry);
  }
  return written;
}

/** `ns`, or the JSON form `{ "namespace": "ns" }`. */
function namespaceIn(text: string): string {
  if (!text.startsWith('{')) return text;
  try {
    return String(JSON.parse(text).namespace ?? '');
  } catch {
    return /"namespace"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? '';
  }
}

function boundStores(
  { namespaces, directives }: Written,
  fileNamespaces: ReadonlySet<string>,
  members: ReadonlyMap<string, Set<string>>,
): { stores: string[]; confidence: number } {
  if (namespaces.size) return { stores: [...namespaces], confidence: 0.9 };
  if (fileNamespaces.size === 1) return { stores: [...fileNamespaces], confidence: 0.8 };
  const named = directives
    .map((d) => /^!?(?:actions|callbacks|state)\.(\w+)/.exec(d.expression)?.[1])
    .filter((name): name is string => !!name);
  const matching = [...members]
    .filter(([, set]) => named.length > 0 && named.every((name) => set.has(name)))
    .map(([store]) => store);
  return { stores: matching.length === 1 ? matching : [], confidence: 0.7 };
}
