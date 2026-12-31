import type { GraphDb } from '@saguri/core';
import { type Bounded, clamp, bounded } from './bounded.ts';

/**
 * Per-language vocabulary, as the registry hands it over.
 *
 * Query deliberately takes the vocabulary as a parameter rather than importing
 * the registry: the classification is data, and keeping it a parameter is what
 * stops language names from leaking into the retrieval layer.
 */
export type Vocabulary = ReadonlyMap<
  string,
  { readonly builtins: ReadonlySet<string>; readonly globals: ReadonlySet<string> }
>;

/**
 * Why a reference has no target.
 *
 * `builtin`, `global` and `platform` are correct outcomes -- the definition is
 * not in the repository, so no resolver could ever find it. `platform` is the
 * framework the repository runs on, named by a pack's catalog: a plugin's
 * calls into its host. `unknown` is the residue that
 * actually measures how blind the packs still are, and the only tier worth
 * looking at when improving resolution.
 */
export type RefClass = 'builtin' | 'global' | 'platform' | 'dependency' | 'undeclared' | 'unknown';

export function classifyUnresolved(
  vocabulary: Vocabulary,
  lang: string | null,
  name: string,
  receiver: string | null,
  /** The module an import statement said this name comes from, if any. */
  externalModule?: string | null,
  /** True when nothing in the index declares this name at all. */
  undeclared?: boolean | null,
  /** The runtime or library global the resolver matched this receiver's root to. */
  runtime?: string | null,
  /** The platform declaration the resolver matched this reference to. */
  platform?: string | null,
): RefClass {
  // The resolver matched an import's target (or the name) to a platform
  // catalog, which is more specific than the import naming some module.
  if (platform) return 'platform';
  // Evidence beats vocabulary: an import statement naming the module is a fact
  // about this reference, while the builtin lists are a guess about the name.
  if (externalModule) return 'dependency';
  // The resolver already matched the receiver's root against this vocabulary --
  // `$( root ).find()` is a call on `$`, which comparing the receiver whole
  // cannot see.
  if (runtime) return 'global';
  const vocab = lang ? vocabulary.get(lang) : undefined;
  if (!vocab) return 'unknown';
  // A receiver decides the question on its own: `Math.round` is external
  // because `Math` is, whatever `round` happens to mean elsewhere.
  if (receiver) {
    if (vocab.globals.has(receiver) || vocab.builtins.has(receiver)) return 'global';
    return undeclared ? 'undeclared' : 'unknown';
  }
  if (vocab.builtins.has(name)) return 'builtin';
  if (vocab.globals.has(name)) return 'global';
  // Last: a name the index never declares cannot be something we failed to
  // pick. What is left in `unknown` is a name that IS declared here, which is
  // the only tier worth working through.
  return undeclared ? 'undeclared' : 'unknown';
}

export interface BlindSpot {
  name: string;
  receiver: string | null;
  lang: string | null;
  /** For the dependency tier: the module the import statement named. */
  module: string | null;
  category: RefClass;
  count: number;
  /** One file the name appears in, so the row is actionable without a query. */
  example: string;
}

interface UnresolvedGroup {
  name: string;
  receiver: string | null;
  lang: string | null;
  module: string | null;
  undeclared: number | null;
  runtime: string | null;
  platform: string | null;
  n: number;
  example: string;
}

/**
 * Distinct unresolved (name, receiver, language) triples, most frequent first.
 *
 * Grouping in SQL rather than classifying row by row keeps this proportional to
 * the number of distinct names, not to the reference count -- on WordPress core
 * that is tens of thousands of rows instead of hundreds of thousands.
 */
function unresolvedGroups(db: GraphDb): UnresolvedGroup[] {
  return db.db
    .prepare(
      `SELECT r.name, r.receiver, f.lang,
              json_extract(r.meta, '$.external') AS module,
              json_extract(r.meta, '$.undeclared') AS undeclared,
              json_extract(r.meta, '$.runtime') AS runtime,
              json_extract(r.meta, '$.platform.qname') AS platform,
              count(*) AS n, min(f.path) AS example
         FROM refs r JOIN files f ON f.id = r.file_id
        WHERE r.resolved_symbol IS NULL
        GROUP BY r.name, r.receiver, f.lang, module, undeclared, runtime, platform
        ORDER BY n DESC, r.name`,
    )
    .all() as UnresolvedGroup[];
}

export interface UnresolvedBreakdown {
  total: number;
  builtin: number;
  global: number;
  platform: number;
  dependency: number;
  undeclared: number;
  unknown: number;
}

/**
 * How the unresolved backlog splits between "no definition exists" and
 * "the packs are blind here".
 *
 * Without this a coverage percentage is unreadable: most of what any resolver
 * misses is the standard library, and quoting the combined number understates
 * the index while hiding the part that is genuinely fixable.
 */
export function unresolvedBreakdown(db: GraphDb, vocabulary: Vocabulary): UnresolvedBreakdown {
  const out: UnresolvedBreakdown = {
    total: 0,
    builtin: 0,
    global: 0,
    platform: 0,
    dependency: 0,
    undeclared: 0,
    unknown: 0,
  };
  for (const g of unresolvedGroups(db)) {
    out.total += g.n;
    out[
      classifyUnresolved(
        vocabulary,
        g.lang,
        g.name,
        g.receiver,
        g.module,
        Boolean(g.undeclared),
        g.runtime,
        g.platform,
      )
    ] += g.n;
  }
  return out;
}

export interface ConfidenceSplit {
  total: number;
  /** Resolved at 0.5 or above: an answer an agent can act on. */
  confident: number;
  /** Resolved below 0.5: a best guess with a candidate list, not an answer. */
  ambiguous: number;
  unresolved: number;
}

/**
 * What a coverage percentage hides.
 *
 * "69% resolved" counts the ambiguous rung, which is a recorded candidate list
 * rather than an answer -- on WordPress core that is 43,271 references, more
 * than a quarter of the repository. Reporting the two together flatters the
 * index and, worse, points work at the wrong place: with declaredness now
 * checked properly, almost nothing is left unresolved that could have been
 * resolved, so the ambiguous tier is where the remaining precision lives.
 */
export function confidenceSplit(db: GraphDb): ConfidenceSplit {
  const one = (sql: string) => db.db.query<{ c: number }, []>(sql).get()?.c ?? 0;
  return {
    total: one(`SELECT count(*) c FROM refs`),
    confident: one(`SELECT count(*) c FROM refs WHERE confidence >= 0.5`),
    ambiguous: one(`SELECT count(*) c FROM refs WHERE resolved_symbol IS NOT NULL AND confidence < 0.5`),
    unresolved: one(`SELECT count(*) c FROM refs WHERE resolved_symbol IS NULL`),
  };
}

export interface BlindSpotOptions {
  limit?: number;
  /** Restrict to one tier; `unknown` is the one worth working through. */
  category?: RefClass;
}

export function blindSpots(
  db: GraphDb,
  vocabulary: Vocabulary,
  options: BlindSpotOptions = {},
): Bounded<BlindSpot> {
  const n = clamp(options.limit);
  const rows = unresolvedGroups(db)
    .map((g) => ({
      name: g.name,
      receiver: g.receiver,
      lang: g.lang,
      module: g.module,
      category: classifyUnresolved(
        vocabulary,
        g.lang,
        g.name,
        g.receiver,
        g.module,
        Boolean(g.undeclared),
        g.runtime,
        g.platform,
      ),
      count: g.n,
      example: g.example,
    }))
    .filter((r) => !options.category || r.category === options.category);
  return bounded(rows, n, rows.length);
}
