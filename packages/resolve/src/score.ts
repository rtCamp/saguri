import type { GraphDb } from '@saguri/core';

/**
 * Scoring resolution against hand-labelled ground truth.
 *
 * "74% of references resolved" is a coverage number. It cannot distinguish a
 * correct edge from a confident wrong one, and a wrong edge is worse than no
 * edge: an agent that follows it reads the wrong function and reasons from it.
 * This scores precision and recall against labels read off the source, so a
 * change to the resolver is measurable rather than plausible.
 *
 * Abstention is scored as a first-class outcome, not as failure. A reference to
 * a builtin, an external library, or genuinely dynamic dispatch *should* stay
 * unresolved, and a resolver that guesses at those is worse than one that does
 * not, however much better its coverage looks.
 */

/** One labelled reference site: `path:line:name` -> the target it must reach. */
export interface Label {
  at: string;
  /** Qualified name, or null for "must abstain". */
  expect: string | null;
  why?: string;
}

export interface ScoreOptions {
  /**
   * Resolutions below this confidence count as abstentions.
   *
   * The resolver records an ambiguous best guess at 0.25 deliberately, as
   * information rather than as an answer. Scoring it as an answer would punish
   * it for keeping a candidate list; scoring at a threshold measures what an
   * agent would actually act on.
   */
  minConfidence?: number;
}

export type Outcome =
  /** Resolved to the labelled target. */
  | 'correct'
  /** Resolved to something else. The failure that matters. */
  | 'wrong'
  /** Labelled resolvable, but left unresolved. */
  | 'missed'
  /** Labelled unresolvable, and correctly left alone. */
  | 'abstained'
  /** Labelled unresolvable, but resolved anyway. */
  | 'overreached'
  /** The label points at a site the index has no reference for. */
  | 'absent';

export interface SiteResult {
  at: string;
  outcome: Outcome;
  expect: string | null;
  got: string | null;
  confidence: number;
  why?: string;
}

export interface Score {
  sites: SiteResult[];
  counts: Record<Outcome, number>;
  /** correct / (correct + wrong + overreached) -- of the answers given, how many are right. */
  precision: number;
  /** correct / (correct + wrong + missed) -- of the answers owed, how many are right. */
  recall: number;
  /** abstained / (abstained + overreached) -- how often it declines when it should. */
  abstention: number;
}

export function scoreResolution(db: GraphDb, labels: readonly Label[], options: ScoreOptions = {}): Score {
  const minConfidence = options.minConfidence ?? 0.5;

  const rows = db.db
    .prepare(
      `SELECT f.path, r.line, r.name, r.confidence, s.qname AS got
         FROM refs r
         JOIN files f ON f.id = r.file_id
         LEFT JOIN symbols s ON s.id = r.resolved_symbol`,
    )
    .all() as { path: string; line: number; name: string; confidence: number; got: string | null }[];

  const actual = new Map<string, { got: string | null; confidence: number }>();
  for (const row of rows) {
    const key = `${row.path}:${row.line}:${row.name}`;
    // A line with the same name twice is a labelling ambiguity, not a resolver
    // problem: keep the first and let the fixture be rewritten to separate them.
    if (!actual.has(key)) actual.set(key, { got: row.got, confidence: row.confidence });
  }

  const sites = labels.map((label): SiteResult => {
    const found = actual.get(label.at);
    const base = { at: label.at, expect: label.expect, ...(label.why ? { why: label.why } : {}) };
    if (!found) return { ...base, outcome: 'absent', got: null, confidence: 0 };

    // Below the threshold the resolver is not claiming an answer, so it is
    // scored as one it declined to give.
    const got = found.confidence >= minConfidence ? found.got : null;
    const outcome: Outcome =
      label.expect === null
        ? got === null
          ? 'abstained'
          : 'overreached'
        : got === null
          ? 'missed'
          : got === label.expect
            ? 'correct'
            : 'wrong';

    return { ...base, outcome, got, confidence: found.confidence };
  });

  const counts: Record<Outcome, number> = {
    correct: 0,
    wrong: 0,
    missed: 0,
    abstained: 0,
    overreached: 0,
    absent: 0,
  };
  for (const site of sites) counts[site.outcome]++;

  const ratio = (numerator: number, denominator: number) => (denominator === 0 ? 1 : numerator / denominator);
  return {
    sites,
    counts,
    precision: ratio(counts.correct, counts.correct + counts.wrong + counts.overreached),
    recall: ratio(counts.correct, counts.correct + counts.wrong + counts.missed),
    abstention: ratio(counts.abstained, counts.abstained + counts.overreached),
  };
}

/** A one-line-per-failure summary, for a test that needs to say what broke. */
export function explainFailures(score: Score): string {
  return score.sites
    .filter(
      (s) =>
        s.outcome === 'wrong' ||
        s.outcome === 'overreached' ||
        s.outcome === 'absent' ||
        s.outcome === 'missed',
    )
    .map(
      (s) =>
        `  ${s.outcome}: ${s.at}\n    expected ${s.expect ?? 'no target'}, got ${s.got ?? 'no target'}` +
        (s.why ? `\n    (${s.why})` : ''),
    )
    .join('\n');
}
