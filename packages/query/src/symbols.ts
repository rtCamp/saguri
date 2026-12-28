import { join } from 'node:path';
import type { GraphDb } from '@saguri/core';

// ------------------------------------------------------------------- symbol

export interface SymbolDetail {
  id: string;
  name: string;
  qname: string;
  kind: string;
  lang: string;
  path: string;
  lineStart: number;
  lineEnd: number;
  signature: string | null;
  doc: string | null;
  summary: string;
  docFields: string;
  docDrift: number;
  provenance: string;
  /** Present for small declarations, saving a file read entirely. */
  inlineSource: string | null;
  callerCount: number;
  calleeCount: number;
}

export function getSymbol(db: GraphDb, id: string): SymbolDetail | null {
  const row = db.db
    .prepare(
      `SELECT s.id, s.name, s.qname, s.kind, s.lang, f.path, f.provenance,
              s.line_start AS lineStart, s.line_end AS lineEnd,
              s.signature, s.doc, s.summary, s.doc_fields AS docFields, s.doc_drift AS docDrift, s.inline_source AS inlineSource,
              (SELECT count(*) FROM edges e WHERE e.dst = s.id AND e.type IN ('calls','constructs')) AS callerCount,
              (SELECT count(*) FROM edges e WHERE e.src = s.id AND e.type IN ('calls','constructs')) AS calleeCount
         FROM symbols s JOIN files f ON f.id = s.file_id
        WHERE s.id = ?`,
    )
    .get(id) as SymbolDetail | null;
  return row ?? null;
}

export interface SymbolCandidate {
  id: string;
  qname: string;
  kind: string;
  path: string;
  line: number;
  provenance: string;
}

/** A name that matches several declarations equally well; the CLI exits 3 and lists them. */
export class AmbiguousSymbolError extends Error {
  readonly exitCode = 3;
  readonly candidates: SymbolCandidate[];
  constructor(name: string, candidates: SymbolCandidate[]) {
    const shown = candidates
      .slice(0, 12)
      .map((c) => `  ${c.qname} (${c.kind}) ${c.path}:${c.line} id=${c.id.slice(0, 8)}`)
      .join('\n');
    super(
      `"${name}" matches ${candidates.length} symbols; retry with Class::member, a namespace tail or an id:\n${shown}${candidates.length > 12 ? `\n  … ${candidates.length - 12} more` : ''}`,
    );
    this.candidates = candidates;
  }
}

const VALUE_KINDS = new Set(['variable', 'constant', 'property', 'parameter', 'field']);

const isTestPath = (path: string) =>
  /(?:^|\/)(?:tests?|__tests__|spec|fixtures?)\/|(?:Test|\.test|\.spec)\.[A-Za-z]+$/.test(path);

/** `A\B::c`, `A.B.c`, `B::c` and `B.c` compare equal segment by segment. */
export const segments = (name: string) => name.split(/::|\\|\.|#|->/).filter(Boolean);

/**
 * Every declaration a name could mean, best tier first.
 *
 * Tiers: an id or id prefix; the exact qualified name; a qualified-name tail
 * on segment boundaries (`ExampleCronJob::run`, `Cron\ExampleCronJob::run`,
 * `ExampleCronJob.run`); the bare name. Within the first tier that matches,
 * declarations that are not values, not tests and are the project's own code
 * are preferred, each step applied only when it leaves something.
 */
export function lookupCandidates(db: GraphDb, nameOrId: string): SymbolCandidate[] {
  if (/^#[\da-f]{6,}$/i.test(nameOrId)) nameOrId = nameOrId.slice(1);
  const select = `SELECT s.id, s.qname, s.kind, f.path, s.line_start AS line, f.provenance FROM symbols s JOIN files f ON f.id = s.file_id`;
  const direct = db.db.prepare(`${select} WHERE s.id = ?`).all(nameOrId) as unknown as SymbolCandidate[];
  if (direct.length) return direct;
  if (nameOrId.length >= 6 && /^[\da-f]+$/i.test(nameOrId)) {
    const short = db.db
      .prepare(`${select} WHERE substr(s.id,1,?)=? ORDER BY s.id LIMIT 2`)
      .all(nameOrId.length, nameOrId) as unknown as SymbolCandidate[];
    if (short.length === 1) return short;
  }
  const narrow = (rows: SymbolCandidate[]): SymbolCandidate[] => {
    for (const keep of [
      (c: SymbolCandidate) => !VALUE_KINDS.has(c.kind),
      (c: SymbolCandidate) => c.provenance !== 'test' && !isTestPath(c.path),
      (c: SymbolCandidate) => c.provenance === 'first_party',
    ]) {
      const kept = rows.filter(keep);
      if (kept.length) rows = kept;
    }
    return rows.sort((a, b) => (a.qname < b.qname ? -1 : a.qname > b.qname ? 1 : a.id < b.id ? -1 : 1));
  };
  // Another name a language pack records for a symbol (a dotted module path).
  const aliased = db.db
    .prepare(`${select} JOIN aliases a ON a.target = s.id WHERE a.alias = ? AND a.kind = 'symbol'`)
    .all(nameOrId.replace(/^\\+/, '')) as unknown as SymbolCandidate[];
  if (aliased.length) return narrow(aliased);
  const wanted = segments(nameOrId);
  // A one-segment qname (a JS local, a global function) is only a bare name;
  // it must not outrank same-named methods.
  if (wanted.length > 1) {
    const exact = db.db
      .prepare(`${select} WHERE s.qname = ? AND s.kind != 'file'`)
      .all(nameOrId) as unknown as SymbolCandidate[];
    if (exact.length) return narrow(exact);
  }
  const last = wanted.at(-1);
  if (!last) return [];
  const named = db.db
    .prepare(`${select} WHERE s.name = ? AND s.kind != 'file'`)
    .all(last) as unknown as SymbolCandidate[];
  if (wanted.length > 1) {
    const tail = named.filter((c) => {
      const have = segments(c.qname);
      return (
        have.length >= wanted.length &&
        wanted.every((part, i) => have[have.length - wanted.length + i] === part)
      );
    });
    if (tail.length) return narrow(tail);
    // `Class::method` for a method the class inherits or uses from a trait.
    const owners = db.db
      .prepare(`${select} WHERE s.name = ? AND s.kind IN ('class','interface','trait','enum')`)
      .all(wanted.at(-2)!) as unknown as SymbolCandidate[];
    const inherited = owners.flatMap((owner) => inheritedMember(db, owner.id, last));
    if (inherited.length) return narrow([...new Map(inherited.map((c) => [c.id, c])).values()]);
    return [];
  }
  return narrow(named);
}

/** The nearest declaration of `member` up a class's extends/implements chain. */
function inheritedMember(db: GraphDb, classId: string, member: string): SymbolCandidate[] {
  const rows = db.db
    .prepare(
      `WITH RECURSIVE up(id, depth) AS (SELECT ?, 0 UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type IN ('extends','implements') WHERE up.depth < 8)
    SELECT s.id, s.qname, s.kind, f.path, s.line_start AS line, f.provenance, up.depth FROM up JOIN symbols c ON c.id = up.id JOIN symbols s ON s.qname = c.qname || '::' || ? JOIN files f ON f.id = s.file_id ORDER BY up.depth`,
    )
    .all(classId, member) as unknown as (SymbolCandidate & { depth: number })[];
  if (!rows.length) return [];
  const nearest = rows[0]!.depth;
  return rows.filter((row) => row.depth === nearest).map(({ depth: _depth, ...row }) => row);
}

/** Resolve a user-supplied name or id to a symbol id; an ambiguous name yields the first candidate. */
export function lookup(db: GraphDb, nameOrId: string): string | null {
  return lookupCandidates(db, nameOrId)[0]?.id ?? null;
}

/** Resolve exactly one symbol, or throw: an ambiguous name lists its candidates (exit 3). */
export function resolveSymbol(db: GraphDb, nameOrId: string): string {
  const candidates = lookupCandidates(db, nameOrId);
  if (candidates.length === 1) return candidates[0]!.id;
  if (candidates.length > 1) throw new AmbiguousSymbolError(nameOrId, candidates);
  throw new Error(`no symbol matches "${nameOrId}"; use brief to find it`);
}
