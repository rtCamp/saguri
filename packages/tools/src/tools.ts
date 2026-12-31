import type { GraphDb } from '@saguri/core';
import * as q from '@saguri/query';
import type { PackVocabulary, Registry } from '@saguri/registry';

/**
 * The agent tool surface.
 *
 * Descriptions are built from vocabulary the packs contribute, not hardcoded.
 * Concrete examples make a tool far more usable to a model, but the examples
 * are framework knowledge and cannot live here -- the pack-isolation check
 * caught exactly that drift once already.
 *
 * Deliberately small and task-shaped. Exposing many graph primitives
 * (`get_callers`, `get_callees`, `bfs_subgraph`, `get_dependency_tree`, ...)
 * invites an agent to make eight calls to assemble what one should return --
 * and every round trip re-pays context. Here the primitives exist,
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
const strs = (description: string) => ({ type: 'array', items: { type: 'string' }, description });

/** Comma-separated or a real array, because agents send both. */
const asStrings = (value: unknown): string[] | undefined => {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === 'string' && value.trim())
    return value
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
  return undefined;
};

function schema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false };
}

/** Resolve a caller-supplied name or id, failing with a useful message. */
function mustLookup(db: GraphDb, value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`"${field}" is required`);
  return q.resolveSymbol(db, value);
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
  const kinds = vocabularies
    .flatMap((v) => v.entityKinds)
    .slice(0, 8)
    .map((k) => `"${k}"`)
    .join(', ');
  const hook = vocabularies.find((v) => v.hookExample)?.hookExample ?? 'a hook name';
  const guidance = vocabularies
    .map((v) => v.guidance)
    .filter(Boolean)
    .join(' ');
  return { frameworks, kinds: kinds || 'none installed', hook, guidance };
}

export function buildTools(registry: Registry): readonly ToolDef[] {
  const v = vocabularyHints(registry.vocabularies());
  const languageVocabulary = registry.vocabularyByLanguage();
  return [
    {
      name: 'context_pack',
      description:
        'Discover relevant code when the entry point or symbol is unknown. Returns a token-budgeted graph slice: matching symbols with signatures, docs and small inline source, bounded outgoing helpers, callers for general discovery, plus matching framework hooks and entities. For a known symbol or relationship, use the targeted symbol, caller, callee, path, impact or hook tool directly. Reuse returned evidence and IDs.',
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
      description: `Every handler of a framework hook, ordered by priority, plus every site that fires it. ${v.guidance} Pattern hooks such as "${v.hook}_*" are matched too.`,
      inputSchema: schema(
        { name: str(`Hook name, e.g. "${v.hook}".`), limit: num('Max handlers. Default 25.') },
        ['name'],
      ),
      run: (db, a) => q.resolveHook(db, String(a.name), asNumber(a.limit)),
    },
    {
      name: 'find_entity',
      description: `Framework entities registered in this repository. Filter by name, kind or framework. Known kinds: ${v.kinds}.`,
      inputSchema: schema({
        name: str('Entity name or substring.'),
        kind: str(`One of: ${v.kinds}.`),
        framework: str(`One of: ${v.frameworks}.`),
        limit: num('Default 25.'),
      }),
      run: (db, a) => {
        const found = q.findEntity(
          db,
          {
            ...(typeof a.name === 'string' ? { name: a.name } : {}),
            ...(typeof a.kind === 'string' ? { kind: a.kind } : {}),
            ...(typeof a.framework === 'string' ? { framework: a.framework } : {}),
          },
          asNumber(a.limit),
        );
        // An entity is a framework registration; a code name asked for here is
        // usually a function or method, which refs and impact answer.
        if (found.items.length || typeof a.name !== 'string') return found;
        const symbols = q.lookupCandidates(db, a.name);
        return symbols.length
          ? {
              ...found,
              error: `no entity named "${a.name}"; it names ${symbols.length} symbol${symbols.length === 1 ? '' : 's'} (${symbols
                .slice(0, 5)
                .map((c) => c.qname)
                .join(', ')}). Use sgr refs, sgr impact or sgr show for code.`,
            }
          : found;
      },
    },
    {
      name: 'impact_of',
      description:
        "What could break if this symbol changes. Reverse reachability over control flow including hook dispatch, so a handler's blast radius includes everything that fires its hook. Results are ranked by distance.",
      inputSchema: schema(
        {
          symbol: str('Symbol name, qualified name, or id.'),
          depth: num('Hops to follow, 1-6. Default 3.'),
          limit: num('Default 25.'),
        },
        ['symbol'],
      ),
      run: (db, a) => {
        // A class that is not in the index (a platform or framework base) is
        // still subclassed here: those subclasses are what its changes reach.
        if (!q.lookupCandidates(db, String(a.symbol)).length) {
          const subclasses = q.subclassesOf(db, { name: String(a.symbol) });
          if (subclasses.length)
            return { items: [], truncated: false, total: 0, subclassesOf: String(a.symbol), subclasses };
        }
        const id = mustLookup(db, a.symbol, 'symbol');
        const result = q.impactOf(db, id, {
          ...(asNumber(a.depth) !== undefined ? { depth: asNumber(a.depth)! } : {}),
          ...(asNumber(a.limit) !== undefined ? { limit: asNumber(a.limit)! } : {}),
        });
        // Changing a base or interface method changes the contract every
        // override and implementation must keep: they are in its blast radius.
        const overriddenBy = q.overridesOf(db, id);
        const target = q.getSymbol(db, id);
        const subclasses =
          target && ['class', 'interface', 'trait', 'enum'].includes(target.kind)
            ? q.subclassesOf(db, { id, name: target.qname })
            : [];
        return {
          ...result,
          ...(overriddenBy.length ? { overriddenBy } : {}),
          ...(subclasses.length ? { subclassesOf: target!.qname, subclasses } : {}),
        };
      },
    },
    {
      name: 'search',
      description:
        'Find symbols by names, qualified names, paths, docs and signatures using lexical search. Use this for a narrow symbol lookup; use context_pack when discovery needs surrounding graph context. No embeddings.',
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
        'Who calls this symbol, with exact file:line call sites so you never need to open a file to find them. Every answer says whose code it is -- first_party, platform, third_party, generated, test -- and `provenance` filters to the side of that boundary you care about. Low-confidence (ambiguous) edges are excluded by default.',
      inputSchema: schema(
        {
          symbol: str('Symbol name, qualified name, or id.'),
          limit: num('Default 25.'),
          min_confidence: num('0-1. Default 0.5, which excludes ambiguous matches.'),
          provenance: strs(
            "Restrict to code of these origins: first_party (this repository's own), platform (the framework it runs on), third_party (a vendored library), generated, test (this repository's test suites). Omit for everything. Every answer says which it is, so ask for first_party when you are working on the project and leave it off when you are debugging into the framework.",
          ),
        },
        ['symbol'],
      ),
      run: (db, a) =>
        q.callers(db, mustLookup(db, a.symbol, 'symbol'), {
          ...(asNumber(a.limit) !== undefined ? { limit: asNumber(a.limit)! } : {}),
          ...(asNumber(a.min_confidence) !== undefined ? { minConfidence: asNumber(a.min_confidence)! } : {}),
          ...(asStrings(a.provenance) ? { provenance: asStrings(a.provenance)! } : {}),
        }),
    },
    {
      name: 'callees',
      description:
        'What this symbol calls, with exact call sites, plus `registrations`: every callback it registers on or removes from a framework hook (hook, callback, priority, site). Every answer says whose code it is, so a call that leaves your project for the framework is visible as such rather than looking like one more of your own functions.',
      inputSchema: schema(
        {
          symbol: str('Symbol name, qualified name, or id.'),
          limit: num('Default 25.'),
          min_confidence: num('0-1. Default 0.5.'),
          provenance: strs(
            "Restrict to code of these origins: first_party (this repository's own), platform (the framework it runs on), third_party (a vendored library), generated, test (this repository's test suites). Omit for everything. Every answer says which it is, so ask for first_party when you are working on the project and leave it off when you are debugging into the framework.",
          ),
        },
        ['symbol'],
      ),
      run: (db, a) => {
        const id = mustLookup(db, a.symbol, 'symbol');
        const options = {
          ...(asNumber(a.limit) !== undefined ? { limit: asNumber(a.limit)! } : {}),
          ...(asNumber(a.min_confidence) !== undefined ? { minConfidence: asNumber(a.min_confidence)! } : {}),
          ...(asStrings(a.provenance) ? { provenance: asStrings(a.provenance)! } : {}),
        };
        return withRegistrations(db, q.callees(db, id, options), [id], options);
      },
    },
    {
      name: 'path_between',
      description:
        'Shortest control-flow path from one symbol to another, following calls and hook dispatch.',
      inputSchema: schema(
        { from: str('Start symbol.'), to: str('End symbol.'), max_depth: num('Default 6.') },
        ['from', 'to'],
      ),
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
        'Index freshness and size. Call this if results look wrong — a stale index is the usual cause, and `stale: true` means the graph was indexed after it was last resolved. `references` splits every reference by confidence — `ambiguous` ones are a recorded candidate list, not an answer, so do not treat them as facts. `unresolved` says why the rest did not resolve: builtins, runtime globals, calls into the platform the code runs on (named by a pack, not in this index), calls into a named dependency, and names nothing here declares.',
      inputSchema: schema({}),
      run: (db) => ({
        ...q.status(db),
        references: q.confidenceSplit(db),
        unresolved: q.unresolvedBreakdown(db, languageVocabulary),
      }),
    },
  ];
}

/**
 * Attach what the given symbols register to an outgoing answer.
 *
 * Additive: the relation fields are untouched, so a consumer reading `items`
 * sees exactly what it saw before. Bounded by the same limit as the relations.
 */
export function withRegistrations<T extends object>(
  db: GraphDb,
  result: T,
  ids: readonly string[],
  options: { limit?: number; minConfidence?: number },
): T & q.Registrations {
  return {
    ...result,
    ...q.registrationsBy(db, ids, {
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.minConfidence !== undefined ? { minConfidence: options.minConfidence } : {}),
    }),
  };
}

export function toolsByName(tools: readonly ToolDef[]): Map<string, ToolDef> {
  return new Map(tools.map((t) => [t.name, t]));
}
