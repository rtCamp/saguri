import type { GraphDb } from '@saguri/core';
import { type Bounded, clamp } from './bounded.ts';

export interface TraceNode {
  id: string;
  qname: string;
  path: string;
  line: number;
  kind: string;
  provenance: string;
  depth: number;
  confidence: number;
  via: string | null;
  parent: string | null;
}
export type TraceCap = 'depth' | 'fanout' | 'nodes';
export interface TraceDiagnostics {
  caps: { depth: number; fanout: number; nodes: number };
  omitted: Record<TraceCap, number>;
  reasons: TraceCap[];
  truncated: boolean;
}
export interface TraceResult {
  items: TraceNode[];
  truncated: boolean;
  depth: number;
  visited: number;
  diagnostics: TraceDiagnostics;
}
// A platform leaf (`platform:<id>:<qname>`) has no symbol row; its edge carries the name and kind.
function details(db: GraphDb) {
  return db.db
    .prepare(`SELECT s.id,s.qname,f.path,s.line_start line,s.kind,f.provenance FROM symbols s JOIN files f ON f.id=s.file_id WHERE s.id=? UNION ALL SELECT id,name qname,'' path,0 line,kind,'first_party' provenance FROM entities WHERE id=?
    UNION ALL SELECT * FROM (SELECT dst id,json_extract(meta,'$.qname') qname,'' path,0 line,json_extract(meta,'$.kind') kind,'platform' provenance FROM edges WHERE dst=? AND type='platform' LIMIT 1)`);
}
/** One eligible edge per neighbour, in the order a trace visits them. */
function nextSteps(db: GraphDb, up: boolean, platform: boolean) {
  const endpoint = up ? 'src' : 'dst';
  // Platform leaves come last, so the caps cut them before this repository's own code.
  return db.db.prepare(`SELECT id,type,confidence FROM (
    SELECT e.${endpoint} id,e.type,e.confidence,COALESCE(json_extract(e.meta,'$.priority'),10) priority,
      row_number() OVER (PARTITION BY e.${endpoint} ORDER BY COALESCE(json_extract(e.meta,'$.priority'),10),e.type) ordinal
    FROM edges e WHERE e.${up ? 'dst' : 'src'}=? AND e.confidence>=?
      AND ((e.type IN ('calls','constructs') OR e.type IN(SELECT kind FROM control_kinds))
        AND (EXISTS(SELECT 1 FROM symbols s WHERE s.id=e.${endpoint}) OR EXISTS(SELECT 1 FROM entities n WHERE n.id=e.${endpoint}))
        ${up || !platform ? '' : "OR e.type='platform'"})
    ) WHERE ordinal=1 ORDER BY type='platform',priority,type,id`);
}

const cap = (value: number | undefined, fallback: number, min: number, max: number) =>
  Math.max(min, Math.min(max, Number.isFinite(value) ? Math.floor(value!) : fallback));

/** `platform: false` leaves out platform catalog leaves: flows are about this repository's own code. */
export function trace(
  db: GraphDb,
  id: string,
  options: {
    up?: boolean;
    depth?: number;
    fanout?: number;
    limit?: number;
    minConfidence?: number;
    platform?: boolean;
  } = {},
): TraceResult {
  const maxDepth = cap(options.depth, 8, 0, 32),
    fanout = cap(options.fanout, 100, 1, 1000),
    limit = cap(options.limit, 200, 1, 5000);
  const floor = Math.max(
    0.5,
    Math.min(1, Number.isFinite(options.minConfidence) ? options.minConfidence! : 0.5),
  );
  const edge = nextSteps(db, options.up === true, options.platform !== false);
  const node = details(db);
  type NodeDetails = Omit<TraceNode, 'depth' | 'confidence' | 'via' | 'parent'>;
  const cache = new Map<string, NodeDetails | null>();
  const lookup = (id: string) => {
    if (!cache.has(id)) cache.set(id, node.get(id, id, id) as NodeDetails | null);
    return cache.get(id)!;
  };
  const seen = new Set<string>();
  // Leaves into the platform have their own budget: they never cost a first-party node.
  let leaves = 0;
  const queue: [string, number, number, string | null, string | null][] = [];
  if (lookup(id)) {
    seen.add(id);
    queue.push([id, 0, 1, null, null]);
  }
  const items: TraceNode[] = [];
  const diagnostics: TraceDiagnostics = {
    caps: { depth: maxDepth, fanout, nodes: limit },
    omitted: { depth: 0, fanout: 0, nodes: 0 },
    reasons: [],
    truncated: false,
  };
  for (let at = 0; at < queue.length; at++) {
    const [current, depth, confidence, via, parent] = queue[at]!;
    const found = lookup(current)!;
    items.push({ ...found, depth, confidence, via, parent });
    if (['platform', 'third_party', 'generated'].includes(found.provenance)) continue;
    let expanded = 0;
    // Apply caps after eligibility. A cycle, parallel edge, missing endpoint or
    // low accumulated confidence does not omit a new reachable declaration.
    // Stream one eligible edge per destination. Rejected candidates never
    // allocate node details or enter the bounded visited-node cache.
    for (const row of edge.raw.iterate(current, floor / confidence)) {
      const step = row as unknown as { id: string; type: string; confidence: number };
      const product = confidence * step.confidence;
      if (seen.has(step.id) || product < floor) continue;
      if (depth >= maxDepth) {
        diagnostics.omitted.depth++;
        continue;
      }
      if (step.type === 'platform') {
        if (leaves >= limit) {
          diagnostics.omitted.nodes++;
          continue;
        }
        leaves++;
        seen.add(step.id);
        queue.push([step.id, depth + 1, product, step.type, current]);
        continue;
      }
      if (expanded >= fanout) {
        diagnostics.omitted.fanout++;
        continue;
      }
      expanded++;
      if (seen.size - leaves >= limit) {
        diagnostics.omitted.nodes++;
        continue;
      }
      seen.add(step.id);
      queue.push([step.id, depth + 1, product, step.type, current]);
    }
  }
  diagnostics.reasons = (['depth', 'fanout', 'nodes'] as const).filter((cap) => diagnostics.omitted[cap] > 0);
  diagnostics.truncated = diagnostics.reasons.length > 0;
  return { items, truncated: diagnostics.truncated, depth: maxDepth, visited: seen.size, diagnostics };
}
/** How a search reached a symbol from its own end. */
interface Reached {
  parent: string | null;
  depth: number;
  via: string | null;
  confidence: number;
  total: number;
}

/** The whole path through the symbol where the two searches met. */
function joinHalves(
  node: ReturnType<typeof details>,
  meeting: string,
  forward: ReadonlyMap<string, Reached>,
  backward: ReadonlyMap<string, Reached>,
): TraceNode[] {
  const ids: string[] = [];
  for (let id: string | null = meeting; id; id = forward.get(id)?.parent ?? null) ids.unshift(id);
  for (let id = backward.get(meeting)?.parent ?? null; id; id = backward.get(id)?.parent ?? null)
    ids.push(id);
  let confidence = 1;
  return ids
    .map((id, depth) => {
      const info = node.get(id, id, id) as TraceNode;
      const record =
        depth === 0
          ? null
          : depth <= forward.get(meeting)!.depth
            ? forward.get(id)
            : backward.get(ids[depth - 1]!);
      confidence *= record?.confidence ?? 1;
      return { ...info, depth, confidence, via: record?.via ?? null, parent: ids[depth - 1] ?? null };
    })
    .filter(Boolean);
}

/**
 * Shortest path over calls, control edges and registrations: registering a
 * callback is how a method reaches it, so "how does A reach B" follows it.
 * `floor` is the minimum confidence of each edge and of the whole path.
 */
export function shortestPath(
  db: GraphDb,
  from: string,
  to: string,
  maxDepth = 8,
  floor = 0.5,
): TraceNode[] | null {
  maxDepth = Math.max(0, Math.min(32, maxDepth));
  const next = (up: boolean) =>
    db.db.prepare(
      `SELECT ${up ? 'src' : 'dst'} id,type,confidence FROM edges WHERE ${up ? 'dst' : 'src'}=? AND confidence>=${floor} AND (type IN('calls','constructs') OR type IN(SELECT kind FROM control_kinds) OR type IN(SELECT kind FROM edge_roles WHERE role='listens')) ORDER BY ${up ? 'src' : 'dst'},type`,
    );
  const outgoing = next(false),
    incoming = next(true),
    node = details(db);
  const forward = new Map<string, Reached>([
    [from, { parent: null, depth: 0, via: null, confidence: 1, total: 1 }],
  ]);
  const backward = new Map<string, Reached>([
    [to, { parent: null, depth: 0, via: null, confidence: 1, total: 1 }],
  ]);
  let left = [from],
    right = [to],
    meeting: string | null = from === to ? from : null;
  for (let depth = 0; depth < maxDepth && !meeting && left.length && right.length; depth++) {
    const up = right.length < left.length;
    const frontier = up ? right : left,
      own = up ? backward : forward,
      other = up ? forward : backward;
    const following: string[] = [];
    let best = Infinity;
    for (const current of frontier) {
      const record = own.get(current)!;
      if (record.depth >= maxDepth) continue;
      const info = node.get(current, current, current) as { provenance: string } | null;
      if (
        !up &&
        current !== from &&
        ['platform', 'third_party', 'generated'].includes(info?.provenance ?? '')
      )
        continue;
      for (const step of (up ? incoming : outgoing).all(current) as {
        id: string;
        type: string;
        confidence: number;
      }[]) {
        const product = record.total * step.confidence;
        if (product < floor) continue;
        if (!own.has(step.id)) {
          own.set(step.id, {
            parent: current,
            depth: record.depth + 1,
            via: step.type,
            confidence: step.confidence,
            total: product,
          });
          following.push(step.id);
        }
        const total = own.get(step.id)!.depth + (other.get(step.id)?.depth ?? Infinity);
        if (
          total <= maxDepth &&
          total < best &&
          own.get(step.id)!.total * (other.get(step.id)?.total ?? 0) >= floor
        ) {
          best = total;
          meeting = step.id;
        }
      }
    }
    if (up) right = following;
    else left = following;
  }
  if (!meeting) return null;
  return joinHalves(node, meeting, forward, backward);
}

export interface ImpactHit {
  id: string;
  qname: string;
  kind: string;
  path: string;
  line: number;
  /** Hops from the changed symbol. 1 is a direct caller. */
  depth: number;
  confidence: number;
}

/**
 * What could break if this symbol changes.
 *
 * Reverse reachability over control-flow edges, including hook dispatch, so a
 * WordPress handler's blast radius includes everything that fires its hook.
 * Bounded by depth and by a frontier cap: capping the recursive term rather
 * than the result set measured 6x faster on a 1.7M-edge graph.
 */
export function impactOf(
  db: GraphDb,
  id: string,
  options: { depth?: number; limit?: number; minConfidence?: number } = {},
): Bounded<ImpactHit> {
  const n = clamp(options.limit);
  const result = trace(db, id, {
    up: true,
    depth: options.depth ?? 3,
    limit: n + 1,
    minConfidence: options.minConfidence ?? 0.5,
  });
  const items = result.items.filter((item) => item.id !== id && item.path);
  return { items: items.slice(0, n), truncated: result.truncated || items.length > n, total: items.length };
}

export interface PathStep {
  id: string;
  qname: string;
  path: string;
  line: number;
}

/** Shortest control-flow path between two symbols, or null. */
export function pathBetween(db: GraphDb, from: string, to: string, maxDepth = 6): PathStep[] | null {
  return shortestPath(db, from, to, maxDepth);
}
