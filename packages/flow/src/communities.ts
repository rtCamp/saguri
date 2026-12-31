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
  // Symbols per file in multi-member groups, for rule 3.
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
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    while (id !== root) {
      const next = parent.get(id) ?? root;
      parent.set(id, root);
      id = next;
    }
    return root;
  };
  const union = (a: string, b: string) => {
    const x = find(a),
      y = find(b);
    if (x === y) return;
    if (x < y) parent.set(y, x);
    else parent.set(x, y);
  };
  for (const group of groups) for (const id of group.slice(1)) union(group[0]!, id);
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
      union(id, groups[pick(weights)]![0]!);
      continue;
    }
    const container = containers.get(id);
    if (container !== undefined && groupOf.has(container)) {
      union(id, container);
      continue;
    }
    const file = files.get(id);
    if (file === undefined) continue;
    const counts = fileGroups.get(file);
    if (counts?.size) union(id, groups[pick(counts)]![0]!);
    // The NUL prefix keeps file anchors apart from symbol IDs; they are dropped below.
    else union(id, `\0file:${String(file)}`);
  }
  const folded = new Map<string, string[]>();
  for (const id of [...groupOf.keys()].sort()) {
    const root = find(id);
    const group = folded.get(root);
    if (group) group.push(id);
    else folded.set(root, [id]);
  }
  return [...folded.values()].sort((a, b) => a[0]!.localeCompare(b[0]!));
}
