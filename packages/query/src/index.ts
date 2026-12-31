/**
 * Retrieval.
 *
 * Shaped around what an agent is actually trying to do, not around graph
 * primitives. Every result is bounded and says so when it was cut short: an
 * agent that does not know its answer is partial re-queries or reasons wrongly.
 *
 * Call sites and small function bodies are returned inline wherever they are
 * known, because the dominant token cost is round trips, not response size.
 */
export type { Bounded } from './bounded.ts';
export { overridesOf, subclassesOf, type Subclass } from './classes.ts';
export { contextPack, type ContextPack } from './context.ts';
export { findEntity, namedEntityWiring, type EntityHit, type EntityWiring } from './entities.ts';
export {
  resolveHook,
  unresolvedHookRegistrations,
  type HookHandler,
  type HookInfo,
  type HookRegistration,
} from './hooks.ts';
export {
  registrationsBy,
  dispatchedBy,
  entityHandlers,
  entityUsers,
  unresolvedCalls,
  type Registration,
  type Registrations,
  type DispatchedBy,
} from './registrations.ts';
export {
  boundaryCalls,
  callees,
  callers,
  platformCallers,
  type Relation,
  type RelationOptions,
} from './relations.ts';
export { reindexSearch, search, type SearchHit } from './search.ts';
export { sourceExcerpt, sourceOutline, type SourceOutline } from './source.ts';
export { status, type Status } from './status.ts';
export {
  AmbiguousSymbolError,
  getSymbol,
  lookup,
  lookupCandidates,
  resolveSymbol,
  type SymbolCandidate,
  type SymbolDetail,
} from './symbols.ts';
export {
  impactOf,
  pathBetween,
  shortestPath,
  trace,
  type ImpactHit,
  type PathStep,
  type TraceCap,
  type TraceDiagnostics,
  type TraceNode,
  type TraceResult,
} from './traversal.ts';
export {
  blindSpots,
  classifyUnresolved,
  confidenceSplit,
  unresolvedBreakdown,
  type BlindSpot,
  type BlindSpotOptions,
  type ConfidenceSplit,
  type RefClass,
  type UnresolvedBreakdown,
  type Vocabulary,
} from './unresolved.ts';
