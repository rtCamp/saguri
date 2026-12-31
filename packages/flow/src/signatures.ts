import type { GraphDb } from '@saguri/core';

/** What one flow does, as weighted tokens two flows can be compared by. */
export interface FlowSignature {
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

interface Step {
  flow_id: string;
  id: string;
  depth: number;
  kind: string;
}

const isCode = (step: Step) => step.kind !== 'file' && step.kind !== 'namespace';

/** Adds to the list kept under `key`. */
function append<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

function readSteps(db: GraphDb): Map<string, Step[]> {
  const steps = new Map<string, Step[]>();
  for (const row of db.db
    .prepare(
      "SELECT fs.flow_id,s.id,fs.depth,s.kind FROM flow_steps fs JOIN symbols s ON s.id=fs.node_id JOIN files f ON f.id=s.file_id WHERE f.provenance='first_party' ORDER BY fs.flow_id,s.id",
    )
    .all() as Step[])
    append(steps, row.flow_id, row);
  return steps;
}

/**
 * What each symbol writes, fires and calls outside the code, as tokens.
 *
 * The query's order ranks the tokens, which keeps every later sum in the same
 * order (including Unicode entity names).
 */
function readEffects(db: GraphDb, sources: ReadonlySet<string>) {
  const bySymbol = new Map<string, string[]>();
  const order = new Map<string, number>();
  for (const row of db.db
    .prepare(
      "SELECT e.src,e.type,en.kind,en.name,en.meta FROM edges e JOIN entities en ON en.id=e.dst WHERE e.confidence>=0.5 AND (e.type LIKE '%:writes' OR e.type LIKE '%:fires' OR e.type LIKE '%:calls_api') ORDER BY e.type,en.kind,en.name,e.src",
    )
    .all() as { src: string; type: string; kind: string; name: string; meta: string }[]) {
    if (!sources.has(row.src) || !concrete(row.name, row.meta)) continue;
    const key = `effect:${token(row.type, row.kind, row.name)}`;
    if (!order.has(key)) order.set(key, order.size);
    append(bySymbol, row.src, key);
  }
  return { bySymbol, order };
}

function readCalls(db: GraphDb, sources: ReadonlySet<string>): Map<string, { dst: string; key: string }[]> {
  const calls = new Map<string, { dst: string; key: string }[]>();
  for (const row of db.db
    .prepare(
      "SELECT e.src,e.dst,e.type FROM edges e JOIN symbols a ON a.id=e.src JOIN files af ON af.id=a.file_id JOIN symbols b ON b.id=e.dst JOIN files bf ON bf.id=b.file_id WHERE af.provenance='first_party' AND bf.provenance='first_party' AND a.kind NOT IN ('file','namespace') AND b.kind NOT IN ('file','namespace') AND e.confidence>=0.5 AND (e.type IN ('calls','constructs') OR e.type IN (SELECT kind FROM control_kinds)) ORDER BY e.src,e.dst,e.type",
    )
    .all() as { src: string; dst: string; type: string }[])
    if (sources.has(row.src))
      append(calls, row.src, { dst: row.dst, key: `edge:${token(row.src, row.type, row.dst)}` });
  return calls;
}

/** What starts each entry point: a hook, a route, a job. */
function readTriggers(db: GraphDb, entries: ReadonlySet<string>): Map<string, string[]> {
  const triggers = new Map<string, string[]>();
  for (const row of db.db
    .prepare(
      "SELECT e.dst,en.kind,en.name,en.meta FROM edges e JOIN entities en ON en.id=e.src WHERE e.confidence>=0.5 AND (e.type LIKE '%:dispatches' OR e.type LIKE '%:routes_to' OR e.type LIKE '%:invokes') ORDER BY e.dst,en.kind,en.name",
    )
    .all() as { dst: string; kind: string; name: string; meta: string }[])
    if (entries.has(row.dst) && concrete(row.name, row.meta))
      append(triggers, row.dst, `trigger:${token(row.kind, row.name)}`);
  return triggers;
}

/** The plugin or theme of each symbol, including single-file WordPress plugins. */
function readUnits(db: GraphDb): Map<string, Set<string>> {
  const units = new Map<string, Set<string>>();
  for (const row of db.db
    .prepare(
      "SELECT e.src,e.dst FROM edges e JOIN entities en ON en.id=e.dst WHERE e.type LIKE '%:belongs_to' AND en.kind IN ('plugin','theme') AND e.confidence>=0.5 ORDER BY e.src,e.dst",
    )
    .all() as { src: string; dst: string }[])
    units.set(row.src, (units.get(row.src) ?? new Set()).add(row.dst));
  return units;
}

/**
 * One signature per flow. Each graph fact is read once and shared by the flows
 * that overlap on it. Uses forward edges between trace depths, never the
 * enumeration order of BFS.
 */
export function readSignatures(db: GraphDb): FlowSignature[] {
  const steps = readSteps(db);
  const flows = (
    db.db.prepare('SELECT id,entry_id,entry_kind FROM flows ORDER BY id').all() as {
      id: string;
      entry_id: string;
      entry_kind: string;
    }[]
  ).filter((flow) => steps.get(flow.id)?.some(isCode));
  const sources = new Set(flows.flatMap((flow) => steps.get(flow.id)!.map((step) => step.id)));
  const effects = readEffects(db, sources);
  const calls = readCalls(db, sources);
  const triggers = readTriggers(db, new Set(flows.map((flow) => flow.entry_id)));
  const units = readUnits(db);
  // Overlapping flows share one string per symbol; large repositories have millions of steps.
  const symbolTokens = new Map([...sources].map((id) => [id, `symbol:${id}`]));

  return flows.map((flow) => {
    const flowSteps = steps.get(flow.id)!;
    const depths = new Map(flowSteps.filter(isCode).map((step) => [step.id, step.depth]));
    const symbols = [...depths.keys()];
    const tokens = new Map<string, number>();
    for (const id of symbols) tokens.set(symbolTokens.get(id)!, 1);
    const flowEffects = new Set(flowSteps.flatMap((step) => effects.bySymbol.get(step.id) ?? []));
    for (const key of [...flowEffects].sort((a, b) => effects.order.get(a)! - effects.order.get(b)!))
      tokens.set(key, 4);
    for (const [src, depth] of depths)
      for (const call of calls.get(src) ?? [])
        if (depths.get(call.dst) === depth + 1) tokens.set(call.key, 2);
    for (const key of triggers.get(flow.entry_id) ?? []) tokens.set(key, 4);
    const flowUnits = new Set(symbols.flatMap((id) => [...(units.get(id) ?? [])]));
    const fullyOwned = symbols.every((id) => units.get(id)?.size === 1);
    return {
      id: flow.id,
      kind: flow.entry_kind,
      unit: fullyOwned && flowUnits.size === 1 ? [...flowUnits][0]! : null,
      tokens,
      weight: 0,
    };
  });
}
