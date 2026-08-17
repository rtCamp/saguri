import type { GraphDb } from '@codegraph/core';
import * as q from '@codegraph/query';
import type { PackVocabulary, Registry } from '@codegraph/registry';

/**
 * The MCP tool surface.
 *
 * Descriptions are built from vocabulary the packs contribute, not hardcoded.
 * Concrete examples make a tool far more usable to a model, but the examples
 * are framework knowledge and cannot live here -- the pack-isolation check
 * caught exactly that drift once already.
 *
 * Deliberately small and task-shaped. Prototype exposes 17 graph primitives
 * (`get_callers`, `get_callees`, `bfs_subgraph`, `get_dependency_tree`, ...),
 * which invites an agent to make eight calls to assemble what one should
 * return -- and every round trip re-pays context. Here the primitives exist,
 * but `context_pack` and `resolve_hook` answer the common questions outright.
 */

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (db: GraphDb, args: Record<string, unknown>) => unknown;
}

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });

function schema(
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false };
}

/** Resolve a caller-supplied name or id, failing with a useful message. */
function mustLookup(db: GraphDb, value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`"${field}" is required`);
  const id = q.lookup(db, value);
  if (!id) throw new Error(`no symbol matches "${value}" — try the search tool first`);
  return id;
}

const asNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

function vocabularyHints(vocabularies: readonly PackVocabulary[]): {
  frameworks: string;
  kinds: string;
  hook: string;
  guidance: string;
} {
  const frameworks = vocabularies.map((v) => `"${v.framework}"`).join(', ') || 'none installed';
  const kinds = vocabularies.flatMap((v) => v.entityKinds).slice(0, 8).map((k) => `"${k}"`).join(', ');
  const hook = vocabularies.find((v) => v.hookExample)?.hookExample ?? 'a hook name';
  const guidance = vocabularies.map((v) => v.guidance).filter(Boolean).join(' ');
  return { frameworks, kinds: kinds || 'none installed', hook, guidance };
}

export function buildTools(registry: Registry): readonly ToolDef[] {
  const v = vocabularyHints(registry.vocabularies());
  const languageVocabulary = registry.vocabularyByLanguage();
  return [
  {
    name: 'context_pack',
    description:
      'START HERE for most tasks. Given a task description, returns a token-budgeted slice of the graph: matching symbols with their signatures, docs and inline source where small, one hop of callers and callees, plus any framework hooks or entities named in the task. One call instead of eight.',
    inputSchema: schema(
      {
        query: str('What you are trying to do, in words. e.g. "change how post revisions are saved"'),
        budget: num('Approximate character budget for the pack. Default 12000.'),
        limit: num('Maximum seed symbols. Default 8.'),
      },
      ['query'],
    ),
    run: (db, a) =>
      q.contextPack(db, String(a.query), {
        ...(asNumber(a.budget) !== undefined ? { budget: asNumber(a.budget)! } : {}),
        ...(asNumber(a.limit) !== undefined ? { limit: asNumber(a.limit)! } : {}),
      }),
  },
  {
    name: 'resolve_hook',
    description:
      `Every handler of a framework hook, ordered by priority, plus every site that fires it. ${v.guidance} Pattern hooks such as "${v.hook}_*" are matched too.`,
    inputSchema: schema(
      { name: str(`Hook name, e.g. "${v.hook}".`), limit: num('Max handlers. Default 25.') },
      ['name'],
    ),
    run: (db, a) => q.resolveHook(db, String(a.name), asNumber(a.limit)),
  },
  {
    name: 'find_entity',
    description:
      `Framework entities registered in this repository. Filter by name, kind or framework. Known kinds: ${v.kinds}.`,
    inputSchema: schema({
      name: str('Entity name or substring.'),
      kind: str(`One of: ${v.kinds}.`),
      framework: str(`One of: ${v.frameworks}.`),
      limit: num('Default 25.'),
    }),
    run: (db, a) =>
      q.findEntity(
        db,
        {
          ...(typeof a.name === 'string' ? { name: a.name } : {}),
          ...(typeof a.kind === 'string' ? { kind: a.kind } : {}),
          ...(typeof a.framework === 'string' ? { framework: a.framework } : {}),
        },
        asNumber(a.limit),
      ),
  },
  {
    name: 'impact_of',
    description:
      'What could break if this symbol changes. Reverse reachability over control flow including hook dispatch, so a handler\'s blast radius includes everything that fires its hook. Results are ranked by distance.',
    inputSchema: schema(
      {
        symbol: str('Symbol name, qualified name, or id.'),
        depth: num('Hops to follow, 1-6. Default 3.'),
        limit: num('Default 25.'),
      },
      ['symbol'],
    ),
    run: (db, a) =>
      q.impactOf(db, mustLookup(db, a.symbol, 'symbol'), {
        ...(asNumber(a.depth) !== undefined ? { depth: asNumber(a.depth)! } : {}),
        ...(asNumber(a.limit) !== undefined ? { limit: asNumber(a.limit)! } : {}),
      }),
  },
  {
    name: 'search',
    description:
      'Lexical search over symbol names, qualified names, paths, docs and signatures. No embeddings. Use context_pack instead when starting a task.',
    inputSchema: schema({ query: str('Search text.'), limit: num('Default 25.') }, ['query']),
    run: (db, a) => q.search(db, String(a.query), asNumber(a.limit)),
  },
  {
    name: 'get_symbol',
    description:
      'Full detail for one symbol, including its signature, doc comment, and full source when the declaration is small enough to inline — which avoids a file read entirely.',
    inputSchema: schema({ symbol: str('Symbol name, qualified name, or id.') }, ['symbol']),
    run: (db, a) => q.getSymbol(db, mustLookup(db, a.symbol, 'symbol')),
  },
  {
    name: 'callers',
    description:
      'Who calls this symbol, with exact file:line call sites so you never need to open a file to find them. Low-confidence (ambiguous) edges are excluded by default.',
    inputSchema: schema(
      {
        symbol: str('Symbol name, qualified name, or id.'),
        limit: num('Default 25.'),
        min_confidence: num('0-1. Default 0.5, which excludes ambiguous matches.'),
      },
      ['symbol'],
    ),
    run: (db, a) =>
      q.callers(db, mustLookup(db, a.symbol, 'symbol'), {
        ...(asNumber(a.limit) !== undefined ? { limit: asNumber(a.limit)! } : {}),
        ...(asNumber(a.min_confidence) !== undefined ? { minConfidence: asNumber(a.min_confidence)! } : {}),
      }),
  },
  {
    name: 'callees',
    description: 'What this symbol calls, with exact call sites.',
    inputSchema: schema(
      {
        symbol: str('Symbol name, qualified name, or id.'),
        limit: num('Default 25.'),
        min_confidence: num('0-1. Default 0.5.'),
      },
      ['symbol'],
    ),
    run: (db, a) =>
      q.callees(db, mustLookup(db, a.symbol, 'symbol'), {
        ...(asNumber(a.limit) !== undefined ? { limit: asNumber(a.limit)! } : {}),
        ...(asNumber(a.min_confidence) !== undefined ? { minConfidence: asNumber(a.min_confidence)! } : {}),
      }),
  },
  {
    name: 'path_between',
    description: 'Shortest control-flow path from one symbol to another, following calls and hook dispatch.',
    inputSchema: schema({ from: str('Start symbol.'), to: str('End symbol.'), max_depth: num('Default 6.') }, ['from', 'to']),
    run: (db, a) =>
      q.pathBetween(
        db,
        mustLookup(db, a.from, 'from'),
        mustLookup(db, a.to, 'to'),
        asNumber(a.max_depth) ?? 6,
      ),
  },
  {
    name: 'status',
    description:
      'Index freshness and size. Call this if results look wrong — a stale index is the usual cause, and `stale: true` means the graph was indexed after it was last resolved. `references` splits every reference by confidence — `ambiguous` ones are a recorded candidate list, not an answer, so do not treat them as facts. `unresolved` says why the rest did not resolve: builtins, runtime globals, calls into a named dependency, and names nothing here declares.',
    inputSchema: schema({}),
    run: (db) => ({
      ...q.status(db),
      references: q.confidenceSplit(db),
      unresolved: q.unresolvedBreakdown(db, languageVocabulary),
    }),
  },
  ];
}

export function toolsByName(tools: readonly ToolDef[]): Map<string, ToolDef> {
  return new Map(tools.map((t) => [t.name, t]));
}
