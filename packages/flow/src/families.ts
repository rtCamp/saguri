import type { GraphDb, FamilyQuality } from '@saguri/core';
import { readSignatures, type FlowSignature } from './signatures.ts';

export interface FamilyOptions {
  cutoff?: number;
  smallSignatureCutoff?: number;
  minSharedTokens?: number;
  maxFlows?: number;
  suspectFlows?: number;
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

type Config = Required<FamilyOptions>;

function checkedConfig(options: FamilyOptions): Config {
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
  return config;
}

/** The flows started the same way, and how many of them share each token. */
interface Cohort {
  flows: FlowSignature[];
  counts: Map<string, number>;
}

/** Weighs each token by how rare it is among flows started the same way. */
function weighTokens(flows: readonly FlowSignature[]): Map<string, Cohort> {
  const cohorts = new Map<string, Cohort>();
  for (const flow of flows) {
    const cohort: Cohort = cohorts.get(flow.kind) ?? { flows: [], counts: new Map() };
    cohort.flows.push(flow);
    for (const key of flow.tokens.keys()) cohort.counts.set(key, (cohort.counts.get(key) ?? 0) + 1);
    cohorts.set(flow.kind, cohort);
  }
  for (const flow of flows) {
    const cohort = cohorts.get(flow.kind)!;
    for (const [key, weight] of flow.tokens) {
      const weighted =
        weight * Math.max(0.05, Math.log((cohort.flows.length + 1) / (cohort.counts.get(key)! + 0.5)));
      flow.tokens.set(key, weighted);
      flow.weight += weighted;
    }
  }
  return cohorts;
}

/** How alike two flows are, or null when they may not share a family. */
function match(a: FlowSignature, b: FlowSignature, config: Config) {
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
}

interface Group {
  flows: FlowSignature[];
  representatives: Set<FlowSignature>;
  capped: boolean;
}

/** The weakest link between a flow and a group, or null when any member does not match. */
function linkage(flow: FlowSignature, group: Group, config: Config): number | null {
  let score = 1;
  for (const other of group.representatives) {
    const found = match(flow, other, config);
    if (!found) return null;
    score = Math.min(score, found.score);
  }
  return score;
}

/**
 * Keep duplicate flows in insertion order and in IDF counts, caps and quality.
 * Only comparison work is deduplicated. Include ownership and entry kind so
 * identical tokens cannot bypass either gate. Token order is stable from SQL.
 */
function findRepresentatives(flows: readonly FlowSignature[]): Map<FlowSignature, FlowSignature> {
  const distinct = new Map<string, FlowSignature>();
  const representative = new Map<FlowSignature, FlowSignature>();
  for (const flow of flows) {
    const key = JSON.stringify([flow.kind, flow.unit, [...flow.tokens]]);
    const first = distinct.get(key) ?? flow;
    distinct.set(key, first);
    representative.set(flow, first);
  }
  return representative;
}

/** Deterministic greedy complete-linkage; every pair in a family must qualify. */
function groupFlows(
  flows: readonly FlowSignature[],
  representative: ReadonlyMap<FlowSignature, FlowSignature>,
  config: Config,
): Group[] {
  const groups: Group[] = [];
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
      const score = linkage(flow, group, config);
      if (score === null) continue;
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
  return groups;
}

/** How alike a family's flows are, over every pair. */
function measurePairs(
  flows: readonly FlowSignature[],
  representative: ReadonlyMap<FlowSignature, FlowSignature>,
) {
  let sum = 0,
    pairs = 0,
    minimum = 1,
    shared = Infinity;
  // Cache only pairs inside this capped family. Preserve per-flow summation
  // order and multiplicity without rescanning identical token maps.
  const scores = new Map<FlowSignature, Map<FlowSignature, ReturnType<typeof similarity>>>();
  for (let i = 0; i < flows.length; i++)
    for (let j = i + 1; j < flows.length; j++) {
      const a = representative.get(flows[i]!)!,
        b = representative.get(flows[j]!)!;
      const row = scores.get(a) ?? new Map<FlowSignature, ReturnType<typeof similarity>>();
      const match = row.get(b) ?? similarity(a, b);
      row.set(b, match);
      scores.set(a, row);
      sum += match.score;
      pairs++;
      minimum = Math.min(minimum, match.score);
      shared = Math.min(shared, match.shared);
    }
  return {
    average_pairwise_jaccard: pairs ? sum / pairs : null,
    minimum_pairwise_jaccard: pairs ? minimum : null,
    minimum_shared_tokens: pairs ? shared : null,
  };
}

function assessFamily(
  group: Group,
  cohort: Cohort,
  representative: ReadonlyMap<FlowSignature, FlowSignature>,
  config: Config,
): FamilyQuality {
  const core = [...group.flows[0]!.tokens.keys()].filter((key) =>
    group.flows.every((flow) => flow.tokens.has(key)),
  );
  const reasons: string[] = [];
  if (group.flows.length >= config.suspectFlows) reasons.push('large_family');
  if (group.capped) reasons.push('family_size_cap');
  const total = cohort.flows.length;
  if (total >= 10 && core.length && core.every((key) => cohort.counts.get(key)! / total >= 0.8))
    reasons.push('ubiquitous_core');
  return {
    version: 1,
    scope: 'canonical_family',
    matching: {
      cutoff: config.cutoff,
      small_signature_cutoff: Math.max(config.cutoff, config.smallSignatureCutoff),
      min_shared_tokens: config.minSharedTokens,
      max_flows: config.maxFlows,
    },
    flow_count: group.flows.length,
    ...measurePairs(group.flows, representative),
    shared_token_count: core.length,
    shared_symbol_count: core.filter((key) => key.startsWith('symbol:')).length,
    suspect: reasons.length > 0,
    reasons,
  };
}

/** Groups flows that do much the same work. */
export function buildFamilies(db: GraphDb, options: FamilyOptions = {}) {
  const config = checkedConfig(options);
  const flows = readSignatures(db);
  const cohorts = weighTokens(flows);
  const representative = findRepresentatives(flows);
  return groupFlows(flows, representative, config).map((group) => {
    const keys = [...new Set(group.flows.flatMap((flow) => [...flow.tokens.keys()]))];
    return {
      flows: group.flows.map((flow) => flow.id),
      members: keys
        .filter((key) => key.startsWith('symbol:'))
        .map((key) => key.slice(7))
        .sort(),
      effects: keys
        .filter((key) => key.startsWith('effect:'))
        .map((key) => {
          const [type, kind, name] = JSON.parse(key.slice(7)) as string[];
          return `${type}:${kind}:${name}`;
        })
        .sort(),
      quality: assessFamily(group, cohorts.get(group.flows[0]!.kind)!, representative, config),
    };
  });
}
