import type { GraphDb } from '@saguri/core';
import { type SymbolDetail, getSymbol } from './symbols.ts';
import { clamp } from './bounded.ts';
import { search, type SearchHit } from './search.ts';
import { callers, callees, boundaryCalls } from './relations.ts';
import { type HookInfo, resolveHook } from './hooks.ts';
import { type EntityHit, findEntity, type EntityWiring, namedEntityWiring } from './entities.ts';

export interface ContextPack {
  query: string;
  symbols: (SymbolDetail & { why: string })[];
  hooks: HookInfo[];
  entities: EntityHit[];
  /** Entities the query names whole, with the symbols wired to them. */
  wiring?: EntityWiring[];
  /** Boundary calls (role `calls` pack edges) the top hit or its nested code makes. */
  reaches?: ReturnType<typeof boundaryCalls>;
  /** Rough character count of the pack, so a caller can budget. */
  size: number;
  truncated: boolean;
}

/**
 * The hits and their neighbours, until the character budget runs out.
 * `named` says the query asked for these symbols by name.
 */
function pickSymbols(db: GraphDb, hits: readonly SearchHit[], named: boolean, budget: number) {
  const symbols: (SymbolDetail & { why: string })[] = [];
  let size = 0;
  let truncated = false;

  const push = (id: string, why: string): boolean => {
    if (symbols.some((s) => s.id === id)) return true;
    const detail = getSymbol(db, id);
    if (!detail) return true;
    const cost =
      (detail.inlineSource?.length ?? 0) + (detail.doc?.length ?? 0) + (detail.signature?.length ?? 0) + 120;
    if (size + cost > budget) {
      truncated = true;
      return false;
    }
    size += cost;
    symbols.push({ ...detail, why });
    return true;
  };

  for (const hit of hits) if (!push(hit.id, 'matched the query')) break;

  // Named-function questions need their implementations and outgoing helpers,
  // rather than unrelated callers that happened to repeat the search words.
  for (const seed of named ? hits : hits.slice(0, 1)) {
    if (truncated) break;
    for (const c of callees(db, seed.id, { limit: 3 }).items) {
      if (!push(c.id, `called by ${seed.name}`)) break;
    }
    if (!named)
      for (const c of callers(db, seed.id, { limit: 3 }).items) {
        if (!push(c.id, `${c.type === 'reads' ? 'names' : 'calls'} ${seed.name}`)) break;
      }
  }

  return { symbols, size, truncated };
}

/**
 * One call that returns what an agent needs to start a task.
 *
 * The dominant token cost is round trips -- eight calls to assemble what one
 * should return. This bundles the search hits, their immediate neighbourhood,
 * inline source where small, and any framework hooks or entities matching the
 * task description, under a character budget.
 */
export function contextPack(
  db: GraphDb,
  query: string,
  options: { budget?: number; limit?: number } = {},
): ContextPack {
  const budget = options.budget ?? 12_000;
  const limit = clamp(options.limit ?? 8);

  const found = search(db, query, limit, { preferFirstParty: true }).items;
  const words = query.match(/[\p{L}\p{N}_$]+/gu) ?? [];
  const identifiers = words.filter((word) => word.includes('_') || /[a-z][A-Z]/.test(word));
  const named = new Set(identifiers.length ? identifiers : [query.trim()]);
  const requested = found.filter((hit) => named.has(hit.name) || named.has(hit.qname));
  const hits = requested.length ? requested : found;
  const { symbols, size, truncated } = pickSymbols(db, hits, requested.length > 0, budget);

  const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const hooks = terms.flatMap((t) => resolveHook(db, t, 10)).slice(0, 3);
  // A compound name in the query (`vendor/store`, `my-block`) names an entity
  // exactly; word fragments of it would match unrelated entities by substring.
  const wiring = namedEntityWiring(db, query);
  // Requests the matched code sends across a boundary (a frontend call to a
  // server method, a queued job): pack edges with the `calls` role from the top
  // hit or anything defined inside it, which a nested function usually makes.
  const reaches = hits.length ? boundaryCalls(db, hits[0]!.id) : [];
  const entities = wiring.length
    ? wiring.map(({ symbols: _symbols, ...entity }) => entity)
    : terms.flatMap((t) => findEntity(db, { name: t }, 5).items).slice(0, 5);

  return {
    query,
    symbols,
    hooks,
    entities,
    ...(wiring.length ? { wiring } : {}),
    ...(reaches.length ? { reaches } : {}),
    size,
    truncated,
  };
}
