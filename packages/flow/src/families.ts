import type { GraphDb, FamilyQuality } from '@saguri/core';

export interface FamilyOptions {
  cutoff?: number;
  smallSignatureCutoff?: number;
  minSharedTokens?: number;
  maxFlows?: number;
  suspectFlows?: number;
}
interface FlowSignature {
  id: string;
  kind: string;
  unit: string | null;
  tokens: Map<string, number>;
  weight: number;
}
const token = (...parts: string[]) => JSON.stringify(parts);
function concrete(name: string, meta: string): boolean {
  const data = JSON.parse(meta) as { pattern?: boolean; dynamic?: boolean; unresolved?: boolean };
  return (
    !!name.trim() &&
    !data.pattern &&
    !data.dynamic &&
    !data.unresolved &&
    !/^(?:\*|<.*>|unknown|dynamic|anything)$/i.test(name.trim())
  );
}

/** Use forward edges between trace depths, never the enumeration order of BFS. */
function signatures(db: GraphDb): FlowSignature[] {
  type Step = { flow_id: string; id: string; depth: number; kind: string };
  const steps = new Map<string, Step[]>();
  for (const row of db.db
    .prepare(
      "SELECT fs.flow_id,s.id,fs.depth,s.kind FROM flow_steps fs JOIN symbols s ON s.id=fs.node_id JOIN files f ON f.id=s.file_id WHERE f.provenance='first_party' ORDER BY fs.flow_id,s.id",
    )
    .all() as Step[]) {
    const group = steps.get(row.flow_id) ?? [];
    group.push(row);
    steps.set(row.flow_id, group);
  }
  const flows = (
    db.db.prepare('SELECT id,entry_id,entry_kind FROM flows ORDER BY id').all() as {
      id: string;
      entry_id: string;
      entry_kind: string;
    }[]
  ).filter((flow) => steps.get(flow.id)?.some((step) => step.kind !== 'file' && step.kind !== 'namespace'));
  const sources = new Set(flows.flatMap((flow) => steps.get(flow.id)!.map((step) => step.id)));
  const entries = new Set(flows.map((flow) => flow.entry_id));
  // Read each graph fact once and reuse its token across overlapping flows.
  // SQL ordering supplies stable ranks, preserving the previous insertion and
  // floating-point summation order (including Unicode entity names).
  const effects = new Map<string, Set<string>>(),
    effectOrder = new Map<string, number>();
  for (const row of db.db
    .prepare(
      "SELECT e.src,e.type,en.kind,en.name,en.meta FROM edges e JOIN entities en ON en.id=e.dst WHERE e.confidence>=0.5 AND (e.type LIKE '%:writes' OR e.type LIKE '%:fires' OR e.type LIKE '%:calls_api') ORDER BY e.type,en.kind,en.name,e.src",
    )
    .all() as { src: string; type: string; kind: string; name: string; meta: string }[]) {
    if (!sources.has(row.src) || !concrete(row.name, row.meta)) continue;
    const key = `effect:${token(row.type, row.kind, row.name)}`;
    if (!effectOrder.has(key)) effectOrder.set(key, effectOrder.size);
    const group = effects.get(row.src) ?? new Set<string>();
    group.add(key);
    effects.set(row.src, group);
  }
  const arcs = new Map<string, { dst: string; key: string }[]>();
  for (const row of db.db
    .prepare(
      "SELECT e.src,e.dst,e.type FROM edges e JOIN symbols a ON a.id=e.src JOIN files af ON af.id=a.file_id JOIN symbols b ON b.id=e.dst JOIN files bf ON bf.id=b.file_id WHERE af.provenance='first_party' AND bf.provenance='first_party' AND a.kind NOT IN ('file','namespace') AND b.kind NOT IN ('file','namespace') AND e.confidence>=0.5 AND (e.type IN ('calls','constructs') OR e.type IN (SELECT kind FROM control_kinds)) ORDER BY e.src,e.dst,e.type",
    )
    .all() as { src: string; dst: string; type: string }[]) {
    if (!sources.has(row.src)) continue;
    const group = arcs.get(row.src) ?? [];
    group.push({ dst: row.dst, key: `edge:${token(row.src, row.type, row.dst)}` });
    arcs.set(row.src, group);
  }
  const triggers = new Map<string, Set<string>>();
  for (const row of db.db
    .prepare(
      "SELECT e.dst,en.kind,en.name,en.meta FROM edges e JOIN entities en ON en.id=e.src WHERE e.confidence>=0.5 AND (e.type LIKE '%:dispatches' OR e.type LIKE '%:routes_to' OR e.type LIKE '%:invokes') ORDER BY e.dst,en.kind,en.name",
    )
    .all() as { dst: string; kind: string; name: string; meta: string }[]) {
    if (!entries.has(row.dst) || !concrete(row.name, row.meta)) continue;
    const group = triggers.get(row.dst) ?? new Set<string>();
    group.add(`trigger:${token(row.kind, row.name)}`);
    triggers.set(row.dst, group);
  }
  // Installed-unit edges cover symbols, including single-file WordPress plugins.
  const owners = new Map<string, Set<string>>();
  for (const row of db.db
    .prepare(
      "SELECT e.src,e.dst FROM edges e JOIN entities en ON en.id=e.dst WHERE e.type LIKE '%:belongs_to' AND en.kind IN ('plugin','theme') AND e.confidence>=0.5 ORDER BY e.src,e.dst",
    )
    .all() as { src: string; dst: string }[]) {
    const units = owners.get(row.src) ?? new Set<string>();
    units.add(row.dst);
    owners.set(row.src, units);
  }
  const result: FlowSignature[] = [];
  const symbolTokens = new Map<string, string>();
  for (const flow of flows) {
    const flowSteps = steps.get(flow.id)!;
    const depths = new Map(
      flowSteps
        .filter((step) => step.kind !== 'file' && step.kind !== 'namespace')
        .map((step) => [step.id, step.depth]),
    );
    const symbols = new Set(depths.keys());
    const tokens = new Map<string, number>();
    for (const id of symbols) {
      const key = symbolTokens.get(id) ?? `symbol:${id}`;
      symbolTokens.set(id, key);
      tokens.set(key, 1);
    }
    const flowEffects = new Set<string>();
    for (const step of flowSteps) for (const key of effects.get(step.id) ?? []) flowEffects.add(key);
    for (const key of [...flowEffects].sort((a, b) => effectOrder.get(a)! - effectOrder.get(b)!))
      tokens.set(key, 4);
    for (const [src, depth] of depths)
      for (const arc of arcs.get(src) ?? []) if (depths.get(arc.dst) === depth + 1) tokens.set(arc.key, 2);
    for (const key of triggers.get(flow.entry_id) ?? []) tokens.set(key, 4);
    const units = new Set([...symbols].flatMap((id) => [...(owners.get(id) ?? [])]));
    const fullyOwned = [...symbols].every((id) => owners.get(id)?.size === 1);
    result.push({
      id: flow.id,
      kind: flow.entry_kind,
      unit: fullyOwned && units.size === 1 ? [...units][0]! : null,
      tokens,
      weight: 0,
    });
  }
  return result;
}

function similarity(a: FlowSignature, b: FlowSignature) {
  let intersection = 0,
    union = 0,
    shared = 0,
    symbols = 0;
  for (const [key, weight] of a.tokens) {
    const other = b.tokens.get(key) ?? 0;
    intersection += Math.min(weight, other);
    union += Math.max(weight, other);
    if (other) {
      shared++;
      if (key.startsWith('symbol:')) symbols++;
    }
  }
  for (const [key, weight] of b.tokens) if (!a.tokens.has(key)) union += weight;
  return { score: union ? intersection / union : 0, shared, symbols };
}

// Conservative allowance for floating-point sums in pruning bounds. Exact
// similarity still decides acceptance and tie-breaking, in its original order.
const boundSlack = (flow: FlowSignature) => 8 * Number.EPSILON * flow.tokens.size * flow.weight;
function prefix(flow: FlowSignature, cutoff: number): string[] {
  const sorted = [...flow.tokens].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const result: string[] = [];
  let remaining = flow.weight;
  for (const [key, weight] of sorted) {
    result.push(key);
    remaining -= weight;
    // Jaccard >= cutoff implies intersection >= cutoff * this signature's
    // weight. Thus a match must share a prefix token if its tail is lighter.
    if (remaining + boundSlack(flow) < cutoff * flow.weight) break;
  }
  return result;
}

/** Deterministic greedy complete-linkage; every pair in a family must qualify. */
export function buildFamilies(db: GraphDb, options: FamilyOptions = {}) {
  const config = {
    cutoff: options.cutoff ?? 0.65,
    smallSignatureCutoff: options.smallSignatureCutoff ?? 0.8,
    minSharedTokens: options.minSharedTokens ?? 2,
    maxFlows: options.maxFlows ?? 100,
    suspectFlows: options.suspectFlows ?? 50,
  };
  for (const key of ['cutoff', 'smallSignatureCutoff'] as const)
    if (!Number.isFinite(config[key]) || config[key] < 0 || config[key] > 1)
      throw new Error(`${key} must be between 0 and 1`);
  for (const key of ['minSharedTokens', 'maxFlows', 'suspectFlows'] as const)
    if (!Number.isSafeInteger(config[key]) || config[key] < 1)
      throw new Error(`${key} must be a positive integer`);
  const flows = signatures(db),
    cohorts = new Map<string, FlowSignature[]>();
  for (const flow of flows) {
    const cohort = cohorts.get(flow.kind) ?? [];
    cohort.push(flow);
    cohorts.set(flow.kind, cohort);
  }
  const frequencies = new Map<FlowSignature, Map<string, number>>();
  for (const cohort of cohorts.values()) {
    const counts = new Map<string, number>();
    for (const flow of cohort)
      for (const key of flow.tokens.keys()) counts.set(key, (counts.get(key) ?? 0) + 1);
    for (const flow of cohort) {
      frequencies.set(flow, counts);
      for (const [key, weight] of flow.tokens) {
        const weighted = weight * Math.max(0.05, Math.log((cohort.length + 1) / (counts.get(key)! + 0.5)));
        flow.tokens.set(key, weighted);
        flow.weight += weighted;
      }
    }
  }
  const matches = (a: FlowSignature, b: FlowSignature) => {
    if (a.kind !== b.kind || (a.unit && b.unit && a.unit !== b.unit)) return null;
    const small = Math.min(a.tokens.size, b.tokens.size) <= 3;
    const cutoff = small ? Math.max(config.cutoff, config.smallSignatureCutoff) : config.cutoff;
    if (Math.min(a.tokens.size, b.tokens.size) < config.minSharedTokens) return null;
    // Intersection cannot exceed the lighter signature; union cannot be less
    // than the heavier one. Reject impossible scores without scanning tokens.
    if (Math.min(a.weight, b.weight) + boundSlack(a) + boundSlack(b) < cutoff * Math.max(a.weight, b.weight))
      return null;
    const shared = similarity(a, b);
    return shared.symbols > 0 && shared.shared >= config.minSharedTokens && shared.score >= cutoff
      ? shared
      : null;
  };
  // Keep duplicate flows in insertion order and in IDF counts, caps and quality.
  // Only comparison work is deduplicated. Include ownership and entry kind so
  // identical tokens cannot bypass either gate. Token order is stable from SQL.
  const distinct = new Map<string, FlowSignature>(),
    representative = new Map<FlowSignature, FlowSignature>();
  for (const flow of flows) {
    const key = JSON.stringify([flow.kind, flow.unit, [...flow.tokens]]);
    const first = distinct.get(key) ?? flow;
    distinct.set(key, first);
    representative.set(flow, first);
  }
  const groups: { flows: FlowSignature[]; representatives: Set<FlowSignature>; capped: boolean }[] = [];
  // Index a weighted prefix of each family's first member. Every qualifying
  // family must match that member, so the bound cannot omit an accepted family.
  // Later members need no index entries. Effects can nominate candidates, but
  // acceptance still requires a shared first-party symbol.
  const index = new Map<string, Map<string, Set<number>>>();
  for (const flow of flows) {
    const candidates = new Set<number>();
    const cohortIndex = index.get(flow.kind) ?? new Map<string, Set<number>>();
    index.set(flow.kind, cohortIndex);
    for (const key of flow.tokens.keys())
      for (const group of cohortIndex.get(key) ?? []) candidates.add(group);
    let best = -1,
      bestScore = -1;
    for (const at of [...candidates].sort((a, b) => a - b)) {
      const group = groups[at]!;
      let score = 1,
        qualified = true;
      for (const other of group.representatives) {
        const match = matches(flow, other);
        if (!match) {
          qualified = false;
          break;
        }
        score = Math.min(score, match.score);
      }
      if (!qualified) continue;
      if (group.flows.length >= config.maxFlows) {
        group.capped = true;
        continue;
      }
      if (score > bestScore) {
        best = at;
        bestScore = score;
      }
    }
    if (best < 0) {
      best = groups.length;
      groups.push({ flows: [], representatives: new Set(), capped: false });
      for (const key of prefix(flow, config.cutoff)) {
        const bucket = cohortIndex.get(key) ?? new Set<number>();
        bucket.add(best);
        cohortIndex.set(key, bucket);
      }
    }
    groups[best]!.flows.push(flow);
    groups[best]!.representatives.add(representative.get(flow)!);
  }
  return groups.map((group) => {
    let sum = 0,
      pairs = 0,
      minimum = 1,
      shared = Infinity;
    // Cache only pairs inside this capped family. Preserve per-flow summation
    // order and multiplicity without rescanning identical token maps.
    const scores = new Map<FlowSignature, Map<FlowSignature, ReturnType<typeof similarity>>>();
    for (let i = 0; i < group.flows.length; i++)
      for (let j = i + 1; j < group.flows.length; j++) {
        const a = representative.get(group.flows[i]!)!,
          b = representative.get(group.flows[j]!)!;
        const row = scores.get(a) ?? new Map<FlowSignature, ReturnType<typeof similarity>>();
        const match = row.get(b) ?? similarity(a, b);
        row.set(b, match);
        scores.set(a, row);
        sum += match.score;
        pairs++;
        minimum = Math.min(minimum, match.score);
        shared = Math.min(shared, match.shared);
      }
    const core = [...group.flows[0]!.tokens.keys()].filter((key) =>
      group.flows.every((flow) => flow.tokens.has(key)),
    );
    const reasons: string[] = [];
    if (group.flows.length >= config.suspectFlows) reasons.push('large_family');
    if (group.capped) reasons.push('family_size_cap');
    const cohort = cohorts.get(group.flows[0]!.kind)!;
    if (
      cohort.length >= 10 &&
      core.length &&
      core.every((key) => frequencies.get(group.flows[0]!)!.get(key)! / cohort.length >= 0.8)
    )
      reasons.push('ubiquitous_core');
    const quality: FamilyQuality = {
      version: 1,
      scope: 'canonical_family',
      matching: {
        cutoff: config.cutoff,
        small_signature_cutoff: Math.max(config.cutoff, config.smallSignatureCutoff),
        min_shared_tokens: config.minSharedTokens,
        max_flows: config.maxFlows,
      },
      flow_count: group.flows.length,
      average_pairwise_jaccard: pairs ? sum / pairs : null,
      minimum_pairwise_jaccard: pairs ? minimum : null,
      minimum_shared_tokens: pairs ? shared : null,
      shared_token_count: core.length,
      shared_symbol_count: core.filter((key) => key.startsWith('symbol:')).length,
      suspect: reasons.length > 0,
      reasons,
    };
    const keys = new Set(group.flows.flatMap((flow) => [...flow.tokens.keys()]));
    return {
      flows: group.flows.map((flow) => flow.id),
      members: [...keys]
        .filter((key) => key.startsWith('symbol:'))
        .map((key) => key.slice(7))
        .sort(),
      effects: [...keys]
        .filter((key) => key.startsWith('effect:'))
        .map((key) => {
          const [type, kind, name] = JSON.parse(key.slice(7)) as string[];
          return `${type}:${kind}:${name}`;
        })
        .sort(),
      quality,
    };
  });
}
