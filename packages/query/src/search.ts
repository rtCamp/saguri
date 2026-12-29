import type { GraphDb } from '@saguri/core';
import { type Bounded, clamp, bounded } from './bounded.ts';

export function reindexSearch(
  db: GraphDb,
  changedPaths?: readonly string[],
  removedSymbols: readonly string[] = [],
): number {
  const raw = db.db;
  db.transaction(() => {
    if (changedPaths) {
      raw.exec(
        'CREATE TEMP TABLE IF NOT EXISTS _search_files(id INTEGER PRIMARY KEY); DELETE FROM _search_files; CREATE TEMP TABLE IF NOT EXISTS _search_symbols(id TEXT PRIMARY KEY); DELETE FROM _search_symbols',
      );
      const file = raw.prepare('INSERT OR IGNORE INTO _search_files SELECT id FROM files WHERE path=?');
      for (const path of changedPaths) file.run(path);
      raw.exec(
        'INSERT OR IGNORE INTO _search_symbols SELECT id FROM symbols WHERE file_id IN(SELECT id FROM _search_files)',
      );
      const removed = raw.prepare('INSERT OR IGNORE INTO _search_symbols VALUES(?)');
      for (const id of removedSymbols) removed.run(id);
      raw.exec('DELETE FROM symbol_fts WHERE symbol_id IN(SELECT id FROM _search_symbols)');
    } else raw.exec(`DELETE FROM symbol_fts`);
    raw.exec(`
    INSERT INTO symbol_fts (symbol_id, name, qname, path, doc, source)
    SELECT s.id, s.name, replace(s.qname, '\\', ' '), f.path,
           s.summary || ' ' || COALESCE(s.doc, ''), COALESCE(s.signature, '')
      FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE s.kind != 'file' ${changedPaths ? 'AND s.file_id IN(SELECT id FROM _search_files)' : ''}
  `);
    if (changedPaths) raw.exec('DROP TABLE _search_files; DROP TABLE _search_symbols');
  });
  return raw.query<{ c: number }, []>(`SELECT count(*) c FROM symbol_fts`).get()?.c ?? 0;
}

export interface SearchHit {
  id: string;
  name: string;
  qname: string;
  kind: string;
  path: string;
  line: number;
  signature: string | null;
  doc: string | null;
  summary: string;
  docFields: string;
  docDrift: number;
  provenance: string;
}

const COLUMNS = `s.id, s.name, s.qname, s.kind, f.path, f.provenance, s.line_start AS line,
  s.signature, s.doc, s.summary`;

/**
 * The words to look for. A brief is asked in prose; "how", "are", "from" as prefix
 * terms match half the tree. Dropped only when something else is left to search for.
 */
function searchTerms(query: string, prose: boolean): string[] {
  const words = query.match(/[\p{L}\p{N}_$]+/gu) ?? [];
  const content = prose ? words.filter((word) => !STOPWORDS.has(word.toLowerCase())) : words;
  return content.length ? content : words;
}

function matchText(
  db: GraphDb,
  terms: readonly string[],
  joiner: 'AND' | 'OR',
  limit: number,
  ownFirst: boolean,
): SearchHit[] {
  const expr = terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(` ${joiner} `);
  try {
    return db.db
      .prepare(
        `SELECT ${COLUMNS}
           FROM symbol_fts x
           JOIN symbols s ON s.id = x.symbol_id
           JOIN files f   ON f.id = s.file_id
          WHERE symbol_fts MATCH ?
          ORDER BY ${ownFirst ? `${OWNERSHIP_TIER},` : ''} bm25(symbol_fts, 10.0, 8.0, 1.0, 2.0, 3.0)
          LIMIT ?`,
      )
      .all(expr, limit) as unknown as SearchHit[];
  } catch {
    return [];
  }
}

/** Symbols the query names outright, in the order it names them. */
function matchNames(db: GraphDb, terms: readonly string[], limit: number): SearchHit[] {
  const names = [
    ...new Set(terms.filter((term) => terms.length === 1 || term.includes('_') || /[a-z][A-Z]/.test(term))),
  ].slice(0, 64);
  if (!names.length) return [];
  const placeholders = names.map(() => '?').join(',');
  const exact = db.db
    .prepare(
      `SELECT ${COLUMNS} FROM symbols s JOIN files f ON f.id=s.file_id
      WHERE s.kind != 'file' AND (s.name IN (${placeholders}) OR s.qname IN (${placeholders}))
      ORDER BY s.id LIMIT ?`,
    )
    .all(...names, ...names, limit) as unknown as SearchHit[];
  return exact.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
}

const unique = (rows: readonly SearchHit[]) => [...new Map(rows.map((row) => [row.id, row])).values()];

/**
 * Lexical search over names, qualified names, paths, docs and signatures.
 *
 * Terms are ANDed rather than ORed: OR's precision degrades as a query gets
 * longer -- exactly backwards for agent queries, which are wordy. Falls
 * back to OR only when AND finds nothing, so a long query still returns
 * something rather than an empty list.
 */
export function search(
  db: GraphDb,
  query: string,
  limit?: number,
  options: { preferFirstParty?: boolean } = {},
): Bounded<SearchHit> {
  const n = clamp(limit);
  const prose = options.preferFirstParty === true;
  const terms = searchTerms(query, prose);
  if (terms.length === 0) return { items: [], truncated: false, total: 0 };
  let rows: SearchHit[];
  if (prose) {
    // A test that repeats every word of the question satisfies AND alone; a brief
    // weighs both pools so the code it is about can still win. It reranks a wider
    // BM25 pool by what each symbol is called.
    const pool = Math.max(n + 1, 64);
    const found = [...matchText(db, terms, 'AND', pool, true), ...matchText(db, terms, 'OR', pool, true)];
    rows = rankForBrief(unique(found), terms).slice(0, n + 1);
  } else {
    rows = matchText(db, terms, 'AND', n + 1, false);
    if (rows.length === 0) rows = matchText(db, terms, 'OR', n + 1, false);
  }

  // A prose query can name several functions. BM25 over their documentation
  // can otherwise rank callers above the functions explicitly requested.
  rows = unique([...matchNames(db, terms, n + 1), ...rows]).slice(0, n + 1);

  // Exact-name matches first: an agent searching a symbol usually knows it.
  const lowered = query.toLowerCase();
  rows.sort((a, b) => Number(b.name.toLowerCase() === lowered) - Number(a.name.toLowerCase() === lowered));

  return bounded(rows, n, rows.length);
}

const STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'can',
  'do',
  'does',
  'for',
  'from',
  'how',
  'i',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'the',
  'this',
  'that',
  'to',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'with',
]);

/** Own code first, then its tests, then everything that is not this repository's. */
const OWNERSHIP_TIER = "CASE f.provenance WHEN 'first_party' THEN 0 WHEN 'test' THEN 1 ELSE 2 END";

const tier = (provenance: string) => (provenance === 'first_party' ? 0 : provenance === 'test' ? 1 : 2);

/** `FeaturesSettingsPage`, `is_feature_enabled`, `Util::x` -> lowercase words. */
function nameWords(name: string): string[] {
  return (
    name
      .replace(/([a-z\d])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

/** `features` matches `feature`, `enabled` matches `enable`; short words must be exact. */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short) && long.length - short.length <= 3;
}

/**
 * Rerank a brief's BM25 pool by what each symbol is called.
 *
 * BM25 over documentation rewards repetition: three helpers whose docs all say
 * "enabled" and "disabled" outrank the one class named after the question. A
 * prose question names the thing it is about, so the score is how many distinct
 * query words the symbol's own name carries, then its owning class, then its
 * author-written summary; a class or interface named by the question is the
 * entry point to the rest. Namespaces are ignored -- every symbol in a theme sits
 * under one called `Theme`. Ownership still comes first, BM25 order breaks ties.
 */
function rankForBrief(rows: SearchHit[], terms: readonly string[]): SearchHit[] {
  const wanted = [...new Set(terms.map((term) => term.toLowerCase()))];
  if (wanted.length < 2) return rows;
  const covered = (words: readonly string[]) =>
    wanted.filter((term) => words.some((word) => sameWord(term, word))).length;
  const scored = rows.map((row, order) => {
    const segments = row.qname.split(/::|\\|\.|#|->/).filter(Boolean);
    const own = covered(nameWords(row.name));
    const owner =
      segments.length > 1 && /::|\.|#|->/.test(row.qname) ? covered(nameWords(segments.at(-2)!)) : 0;
    const summary = covered(nameWords(`${row.summary ?? ''}`));
    const type = own > 0 && ['class', 'interface', 'trait', 'enum'].includes(row.kind) ? 1 : 0;
    return { row, order, score: own * 3 + owner + summary + type };
  });
  scored.sort(
    (a, b) => tier(a.row.provenance) - tier(b.row.provenance) || b.score - a.score || a.order - b.order,
  );
  return scored.map((item) => item.row);
}
