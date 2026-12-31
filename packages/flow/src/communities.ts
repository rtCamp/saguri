import Graph from 'graphology';
import louvain from 'graphology-communities-louvain';
import type { GraphDb } from '@saguri/core';
import { rows } from './rows.ts';

/** Sets of ids that can be merged; each is known by its smallest member. */
class DisjointSets {
  readonly #parent = new Map<string, string>();

  find(id: string): string {
    let root = id;
    for (let next = this.#parent.get(root); next !== undefined; next = this.#parent.get(root)) root = next;
    while (id !== root) {
      const next = this.#parent.get(id)!;
      this.#parent.set(id, root);
      id = next;
    }
    return root;
  }

  union(a: string, b: string): void {
    const x = this.find(a),
      y = this.find(b);
    if (x < y) this.#parent.set(y, x);
    else if (y < x) this.#parent.set(x, y);
  }

  /** The ids given, sorted within their set, ordered by first member. */
  groups(ids: Iterable<string>): string[][] {
    const groups = new Map<string, string[]>();
    for (const id of [...ids].sort()) {
      const root = this.find(id);
      const group = groups.get(root);
      if (group) group.push(id);
      else groups.set(root, [id]);
    }
    return [...groups.values()].sort((a, b) => a[0]!.localeCompare(b[0]!));
  }
}

/** Symbols per file in each multi-member group, for rule 3 below. */
function countByFile(
  groups: readonly (readonly string[])[],
  files: ReadonlyMap<string, string | number>,
): Map<string | number, Map<number, number>> {
  const fileGroups = new Map<string | number, Map<number, number>>();
  groups.forEach((group, index) => {
    if (group.length < 2) return;
    for (const id of group) {
      const file = files.get(id);
      if (file === undefined) continue;
      const counts = fileGroups.get(file) ?? new Map<number, number>();
      counts.set(index, (counts.get(index) ?? 0) + 1);
      fileGroups.set(file, counts);
    }
  });
  return fileGroups;
}

/**
 * Fold singleton communities into the nearest community.
 *
 * Louvain only sees call-like edges, so a symbol nothing calls (an unused
 * method, a constant, a module-level variable) is isolated and becomes a
 * community of one. On small repositories those dominate the output. Each
 * singleton chooses an anchor from the pre-fold groups, so the result does
 * not depend on the order in which singletons are visited:
 *
 * 1. With edges: the neighbouring group with the largest summed edge weight.
 * 2. Isolated with an enclosing symbol in the graph: that symbol (a method
 *    follows its class, a local follows its function).
 * 3. Isolated at file level: the multi-member group holding most symbols of
 *    the same file; otherwise the file's other isolated top-level symbols.
 *
 * Ties go to the group whose first (smallest) member sorts first. Anchors are
 * joined transitively, so a nested chain of isolated symbols folds together.
 * A file with a single isolated symbol and no other community stays a
 * singleton: there is nothing nearer to fold it into.
 *
 * @param groups      Members sorted within each group.
 * @param neighbours  Symmetric edge weights between graph nodes.
 * @param containers  Nearest enclosing graph symbol of each node, if any.
 * @param files       File of each node.
 * @returns Groups with members sorted, ordered by their first member.
 */
export function foldSingletons(
  groups: readonly (readonly string[])[],
  neighbours: ReadonlyMap<string, ReadonlyMap<string, number>>,
  containers: ReadonlyMap<string, string>,
  files: ReadonlyMap<string, string | number>,
): string[][] {
  const groupOf = new Map<string, number>();
  groups.forEach((group, index) => {
    for (const id of group) groupOf.set(id, index);
  });
  const better = (index: number, score: number, best: number, bestScore: number) =>
    score > bestScore || (score === bestScore && groups[index]![0]! < groups[best]![0]!);
  const fileGroups = countByFile(groups, files);
  const sets = new DisjointSets();
  for (const group of groups) for (const id of group.slice(1)) sets.union(group[0]!, id);
  const pick = (scores: Map<number, number>) => {
    let best = -1,
      bestScore = -Infinity;
    for (const [index, score] of scores)
      if (best < 0 || better(index, score, best, bestScore)) {
        best = index;
        bestScore = score;
      }
    return best;
  };
  for (const [index, group] of groups.entries()) {
    if (group.length !== 1) continue;
    const id = group[0]!;
    const weights = new Map<number, number>();
    for (const [other, weight] of neighbours.get(id) ?? []) {
      const at = groupOf.get(other);
      if (at !== undefined && at !== index) weights.set(at, (weights.get(at) ?? 0) + weight);
    }
    if (weights.size) {
      sets.union(id, groups[pick(weights)]![0]!);
      continue;
    }
    const container = containers.get(id);
    if (container !== undefined && groupOf.has(container)) {
      sets.union(id, container);
      continue;
    }
    const file = files.get(id);
    if (file === undefined) continue;
    const counts = fileGroups.get(file);
    if (counts?.size) sets.union(id, groups[pick(counts)]![0]!);
    // The NUL prefix keeps file anchors apart from symbol IDs; they are dropped below.
    else sets.union(id, `\0file:${String(file)}`);
  }
  return sets.groups(groupOf.keys());
}

/** Where a symbol is declared, for symbols no edge says anything about. */
interface Placement {
  file: number;
  scope: number | null;
}

/** First-party symbols and the weighted, undirected edges between them. */
function loadGraph(db: GraphDb): { graph: Graph; placement: Map<string, Placement> } {
  const graph = new Graph({ type: 'undirected', allowSelfLoops: false });
  const placement = new Map<string, Placement>();
  for (const row of rows<{ id: string; file_id: number; scope_id: number | null }>(
    db,
    "SELECT s.id,s.file_id,s.scope_id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.provenance='first_party' AND s.kind NOT IN ('file','namespace') ORDER BY s.id",
  )) {
    graph.addNode(row.id);
    placement.set(row.id, { file: row.file_id, scope: row.scope_id });
  }
  for (const edge of rows<{ src: string; dst: string; weight: number }>(
    db,
    'SELECT e.src,e.dst,e.confidence*COALESCE(k.weight,1) weight FROM edges e LEFT JOIN control_kinds k ON k.kind=e.type WHERE e.confidence>=0.5 ORDER BY e.src,e.dst,e.type',
  )) {
    if (edge.src === edge.dst || !graph.hasNode(edge.src) || !graph.hasNode(edge.dst)) continue;
    if (graph.hasEdge(edge.src, edge.dst))
      graph.updateEdgeAttribute(edge.src, edge.dst, 'weight', (weight: number) => weight + edge.weight);
    else graph.addEdge(edge.src, edge.dst, { weight: edge.weight });
  }
  return { graph, placement };
}

/** Louvain communities, each split into the parts that are actually connected. */
function detect(graph: Graph): string[][] {
  let seed = 0x5a671;
  const rng = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const communities = graph.order ? louvain(graph, { rng, randomWalk: false }) : {};
  // Louvain may join parts with no edge between them, so only edges inside one
  // community hold it together.
  const connected = new DisjointSets();
  for (const edge of graph.edges()) {
    const [a, b] = graph.extremities(edge);
    if (communities[a] === communities[b]) connected.union(a, b);
  }
  return connected.groups(graph.nodes());
}

function edgeWeights(graph: Graph): Map<string, Map<string, number>> {
  const neighbours = new Map<string, Map<string, number>>();
  graph.forEachEdge((_edge, attributes, a, b) => {
    for (const [x, y] of [
      [a, b],
      [b, a],
    ] as const) {
      const map = neighbours.get(x) ?? new Map<string, number>();
      map.set(y, (map.get(y) ?? 0) + (attributes.weight as number));
      neighbours.set(x, map);
    }
  });
  return neighbours;
}

/** The nearest symbol in the graph that encloses each one. */
function findContainers(
  db: GraphDb,
  graph: Graph,
  placement: ReadonlyMap<string, Placement>,
): Map<string, string> {
  // Scope trees are per file (the indexer only parents a scope within its own
  // file), so placed first-party symbols can only reach first-party scopes.
  const scopes = new Map(
    rows<{ id: number; parent_id: number | null; symbol_id: string | null }>(
      db,
      "SELECT sc.id,sc.parent_id,sc.symbol_id FROM scopes sc JOIN files f ON f.id=sc.file_id WHERE f.provenance='first_party' ORDER BY sc.id",
    ).map((row) => [row.id, row]),
  );
  const containers = new Map<string, string>();
  for (const [id, { scope }] of placement) {
    for (let at = scope, steps = 0; at !== null && steps <= scopes.size; steps++) {
      const row = scopes.get(at);
      if (!row) break;
      if (row.symbol_id && row.symbol_id !== id && graph.hasNode(row.symbol_id)) {
        containers.set(id, row.symbol_id);
        break;
      }
      at = row.parent_id;
    }
  }
  return containers;
}

/** Groups of first-party symbols that mostly use each other. */
export function findCommunities(db: GraphDb): string[][] {
  const { graph, placement } = loadGraph(db);
  const files = new Map([...placement].map(([id, { file }]) => [id, file]));
  return foldSingletons(detect(graph), edgeWeights(graph), findContainers(db, graph, placement), files);
}
