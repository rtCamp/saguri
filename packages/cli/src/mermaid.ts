import type { GraphDb } from '@saguri/core';
import { lookupCandidates, resolveSymbol, trace } from '@saguri/query';

export const MERMAID_COMMANDS: readonly string[] = ['path', 'trace', 'impact', 'flow'];

interface Node {
  id: string;
  qname: string;
  path: string;
  line: number;
  kind?: string;
}
/** One node and the edge that attaches it to a node drawn earlier. */
interface Step {
  node: Node;
  edge?: { from: string; to: string; label: string; dashed?: boolean };
}

/** Draw a query result as a Mermaid flowchart. */
export function mermaid(
  db: GraphDb,
  command: string,
  args: Record<string, unknown>,
  result: any,
  budget = 3000,
): string {
  if (!(budget > 0)) throw new Error('--budget must be a positive number');
  const { steps, truncated = false, note } = diagram(db, command, args, result);
  // Same response cap as the other formats.
  const cap = Math.min(24_000, Math.max(512, Math.floor(budget) * 3)) - 200;
  const ids = new Map<string, string>();
  const lines = ['flowchart LR'];
  let size = 0,
    drawn = 0;
  for (const { node, edge } of steps) {
    const next: string[] = [];
    if (!ids.has(node.id)) {
      ids.set(node.id, `n${ids.size}`);
      next.push(`  ${ids.get(node.id)}${shape(node)}`);
    }
    if (edge)
      next.push(
        `  ${ids.get(edge.from)} ${edge.dashed ? '-.->' : '-->'}|"${escape(edge.label)}"| ${ids.get(edge.to)}`,
      );
    size += next.join('\n').length + 1;
    if (size > cap) break;
    lines.push(...next);
    drawn++;
  }
  if (note) lines.push(`  note["${escape(note)}"]`);
  if (drawn < steps.length) lines.push(`  more["${steps.length - drawn} more not shown: raise --budget"]`);
  else if (truncated) lines.push('  more["More not shown: raise --depth or --limit"]');
  return lines.join('\n') + '\n';
}

function diagram(
  db: GraphDb,
  command: string,
  args: Record<string, unknown>,
  result: any,
): { steps: Step[]; truncated?: boolean; note?: string } {
  if (command === 'path') return { steps: tree(result.items, false), note: result.error };
  if (command === 'trace')
    return { steps: tree(result.items, args.up === true), truncated: result.truncated };
  if (command === 'flow') {
    if (!args.symbol) throw new Error('flow --format mermaid needs --symbol <entry>');
    if (!result.length) return { steps: [], note: `no stored flow starts at ${String(args.symbol)}` };
    // Stored steps keep no parent, so repeat the trace the flow was built from.
    const stored = new Set(result.map((row: { node_id: string }) => row.node_id));
    const flow = trace(db, result[0].entry_id, { depth: 8, fanout: 1000, limit: 5000, platform: false });
    return {
      steps: tree(
        flow.items.filter((item) => stored.has(item.id)),
        false,
      ),
      truncated: flow.truncated,
    };
  }
  // The impact result leaves out the symbol itself and the hooks in between; the trace has them.
  let base: Node = { id: 'base', qname: String(args.symbol), path: '', line: 0, kind: 'external' };
  let steps: Step[] = [{ node: base }];
  if (lookupCandidates(db, String(args.symbol)).length) {
    const id = resolveSymbol(db, String(args.symbol));
    const items = trace(db, id, { up: true, depth: Number(args.depth ?? 3), limit: 5000 }).items;
    const byId = new Map(items.map((item) => [item.id, item]));
    const keep = new Set([id]);
    for (const hit of result.items)
      for (let at: string | null = hit.id; at && !keep.has(at); at = byId.get(at)?.parent ?? null)
        keep.add(at);
    base = byId.get(id)!;
    steps = tree(
      items.filter((item) => keep.has(item.id)),
      true,
    );
  }
  for (const node of result.overriddenBy ?? [])
    steps.push({ node, edge: { from: node.id, to: base.id, label: 'overrides', dashed: true } });
  const classes = new Map([[base.qname, base.id]]);
  for (const node of result.subclasses ?? []) {
    steps.push({
      node,
      edge: { from: node.id, to: classes.get(node.extends) ?? base.id, label: 'extends', dashed: true },
    });
    classes.set(node.qname, node.id);
  }
  return { steps, truncated: result.truncated };
}

/** Edges point the way execution goes, so a trace of callers is reversed. */
function tree(
  items: readonly (Node & { parent: string | null; via: string | null; confidence: number })[],
  up: boolean,
): Step[] {
  return items.map((node) =>
    node.parent === null
      ? { node }
      : {
          node,
          edge: {
            from: up ? node.id : node.parent,
            to: up ? node.parent : node.id,
            label: `${node.via} ${node.confidence.toFixed(2)}`,
          },
        },
  );
}

function shape(node: Node): string {
  if (node.path) return `["${label(node.qname, `${node.path}:${node.line}`)}"]`;
  if (node.id.startsWith('platform:'))
    return `[["${label(node.qname, `platform ${node.id.split(':')[1]}`)}"]]`;
  if (node.kind === 'external') return `[["${label(node.qname, 'not in this index')}"]]`;
  return `(["${label(`${node.kind} ${node.qname}`)}"])`;
}

const label = (...lines: string[]) => escape(lines.join('\n')).replaceAll('\n', '<br/>');

/** Mermaid reads labels as HTML and Markdown, so `__init__` would turn bold and `App\name` could break the line. */
function escape(text: string): string {
  const emphasis = /(^|[^\p{L}\p{N}])_[^]*_($|[^\p{L}\p{N}])|\*[^]*\*/u.test(text);
  const plain = text.replace(/\\/g, '\\\\').replace(/["#%&<>`]/g, (char) => `#${char.charCodeAt(0)};`);
  return emphasis ? plain.replace(/[_*]/g, '\\$&') : plain;
}
