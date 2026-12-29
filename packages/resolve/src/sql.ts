import type { GraphDb } from '@saguri/core';

/** Guard against pathological or cyclic scope and inheritance chains. */
export const MAX_CHAIN_DEPTH = 64;

export type Raw = GraphDb['db'];
export type Statement = ReturnType<Raw['prepare']>;

/**
 * Apply a resolution pass.
 *
 * The candidate set is materialised before the UPDATE rather than left as a
 * CTE. A CTE referenced twice -- once in the SET subquery and once in WHERE --
 * is re-evaluated per updated row by SQLite, which measured 36.8s of a 40s
 * resolve on WordPress core. Materialising it makes the same pass ~0.2s.
 *
 * `select` must yield columns (ref_id, sym).
 */
export function applyPass(raw: Raw, select: string, confidence: number): void {
  raw.exec(`DROP TABLE IF EXISTS _hit`);
  raw.exec(`CREATE TEMP TABLE _hit AS ${select}`);
  raw.exec(`CREATE UNIQUE INDEX _hit_ref ON _hit(ref_id)`);
  raw.exec(`
    UPDATE refs SET
      resolved_symbol = (SELECT sym FROM _hit WHERE _hit.ref_id = refs.id),
      confidence = ${confidence}
    WHERE id IN (SELECT ref_id FROM _hit)
  `);
  raw.exec(`DROP TABLE IF EXISTS _hit`);
}

/** The same materialisation, for bindings (keyed by rowid). */
export function applyBindingPass(raw: Raw, select: string): void {
  raw.exec(`DROP TABLE IF EXISTS _bhit`);
  raw.exec(`CREATE TEMP TABLE _bhit AS ${select}`);
  raw.exec(`CREATE UNIQUE INDEX _bhit_rid ON _bhit(rid)`);
  raw.exec(`
    UPDATE bindings SET target_symbol = (SELECT sym FROM _bhit WHERE _bhit.rid = bindings.rowid)
    WHERE rowid IN (SELECT rid FROM _bhit)
  `);
  raw.exec(`DROP TABLE IF EXISTS _bhit`);
}

/**
 * Not a name written as global, like PHP's `\count()` or `\RuntimeException`.
 * It means that one declaration, so a same-named symbol elsewhere is never it.
 */
export const NOT_GLOBAL = `COALESCE(instr(json_extract(r.meta, '$.qualified'), '\\'), 1) != 0`;

/**
 * Whether a bare name in this file can mean the function or class `s`. PHP only
 * looks in the file's own namespace and the global one, so `json_decode()` is
 * never `Vendor\Http\json_decode`. Imports have had their turn by now.
 */
export const nameable = (file: string): string => `(s.klass NOT IN ('function', 'type') OR NOT EXISTS (
  SELECT 1 FROM _filens n WHERE n.file_id = ${file} AND s.qname NOT IN (s.name, n.prefix || s.name)))`;

/** PHP ignores case, so `new WP_Scripts()` and `wp_scripts()` are spelled alike: one is a class, the other a function.
 * A class can also give a constant and a method one name, and a call only ever reaches the method. */
export const KIND_FITS = `(s.lang <> 'php' OR r.role IN ('read','write') OR s.klass = 'member' AND r.role <> 'call'
  OR s.klass = CASE WHEN r.role <> 'call' THEN 'type' WHEN r.receiver IS NULL THEN 'function' ELSE 'method' END)`;

/** A binding `p` whose value the code around it does not state: a parameter, or a name taken out of an object. */
export const NO_KNOWN_VALUE = `(p.kind IN ('param','prop') OR p.kind IN ('alias','assign') AND p.target_qname IS NULL)`;

export function count(raw: Raw, sql: string): number {
  return raw.query<{ c: number }, []>(sql).get()?.c ?? 0;
}
