import { type Raw, count } from './sql.ts';

/** One platform's declarations, as a pack ships them. */
export interface PlatformDeclarations {
  /** Stable id, used in leaf node ids. */
  readonly id: string;
  readonly label: string;
  /** The language whose files may call into it. */
  readonly language: string;
  /** Catalog version; a change re-resolves everything. */
  readonly version: string;
  /** Function names only code written for this platform calls. */
  readonly markers: readonly string[];
  /** Name -> kind (`function`, `class`, `interface`, `trait`), loaded lazily. */
  readonly declarations: () => ReadonlyMap<string, string>;
  /** Global variables the platform sets -> the class each one holds. */
  readonly globals?: Readonly<Record<string, string>>;
  /** Folders whose children are separate packages, such as `plugins`. */
  readonly packageDirs?: readonly string[];
}

/** Edge type from a symbol to a platform leaf. */
export const PLATFORM_EDGE = 'platform';

/**
 * Which platform catalogs apply to this index, loaded into `_platform`.
 *
 * Two facts about the index decide it, never the checkout's directory names. A
 * plugin references the platform's markers (its hook functions) and declares
 * none of the platform; an index of the platform itself declares most of the
 * catalog, and every one of those names already resolves to a real symbol.
 * Requiring a marker keeps a PHP application that happens to call `__()` from
 * being read as code for a platform it never runs on.
 */
export function activePlatforms(
  raw: Raw,
  platforms: readonly PlatformDeclarations[] | undefined,
): PlatformDeclarations[] {
  raw.exec(`DROP TABLE IF EXISTS _platform`);
  raw.exec(
    `CREATE TEMP TABLE _platform (lang TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, platform TEXT NOT NULL, PRIMARY KEY (lang, name))`,
  );
  const active: PlatformDeclarations[] = [];
  for (const platform of platforms ?? []) {
    if (platform.markers.length === 0) continue;
    const marks = platform.markers.map(() => '?').join(',');
    // A marker the global way, as `buildPlatformNames` reads names: unqualified
    // or fully qualified, and not imported from somewhere else in its file.
    const referenced = raw
      .prepare(
        `SELECT 1 FROM refs r JOIN files f ON f.id = r.file_id
        WHERE f.lang = ? AND r.receiver IS NULL AND r.name IN (${marks})
          AND (json_extract(r.meta, '$.qualified') IS NULL OR ltrim(json_extract(r.meta, '$.qualified'), '\\') = r.name)
          AND (json_extract(r.meta, '$.qualified') IS NOT NULL OR NOT EXISTS (
            SELECT 1 FROM bindings b JOIN scopes sc ON sc.id = b.scope_id
             WHERE sc.file_id = r.file_id AND b.kind = 'use' AND b.local_name = r.name
               AND ltrim(b.target_qname, '\\') != r.name))
        LIMIT 1`,
      )
      .get(platform.language, ...platform.markers);
    const imported =
      referenced ??
      raw
        .prepare(
          `SELECT 1 FROM bindings b JOIN scopes sc ON sc.id = b.scope_id JOIN files f ON f.id = sc.file_id
        WHERE f.lang = ? AND b.kind = 'use' AND ltrim(b.target_qname, '\\') IN (${marks}) LIMIT 1`,
        )
        .get(platform.language, ...platform.markers);
    if (!imported) continue;
    const declarations = platform.declarations();
    const functions = [...declarations].filter(([, kind]) => kind === 'function').map(([name]) => name);
    raw.exec(`DROP TABLE IF EXISTS _platform_fn`);
    raw.exec(`CREATE TEMP TABLE _platform_fn (name TEXT PRIMARY KEY)`);
    const fn = raw.prepare(`INSERT OR IGNORE INTO _platform_fn (name) VALUES (?)`);
    for (const name of functions) fn.run(name);
    const declared = count(
      raw,
      `SELECT count(DISTINCT s.qname) c FROM symbols s JOIN _platform_fn p ON p.name = s.qname
      WHERE s.kind = 'function' AND s.lang = '${platform.language.replace(/'/g, "''")}'`,
    );
    raw.exec(`DROP TABLE IF EXISTS _platform_fn`);
    if (declared * 2 >= functions.length) continue;
    const insert = raw.prepare(
      `INSERT OR IGNORE INTO _platform (lang, name, kind, platform) VALUES (?, ?, ?, ?)`,
    );
    for (const [name, kind] of declarations) insert.run(platform.language, name, kind, platform.id);
    active.push(platform);
  }
  return active;
}

/**
 * What each unresolved reference means, for matching against `_platform`.
 *
 * An unqualified name means the target of the nearest `use` import of it
 * (`use function Host\escape as e` makes `e()` mean `Host\escape`); a
 * qualified one means what was written, because imports never rewrite it.
 * Evidence of a dependency is not consulted: an import whose target the
 * catalog declares is the platform, whatever an earlier pass concluded.
 */
export function buildPlatformNames(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _platform_name`);
  raw.exec(`
    CREATE TEMP TABLE _platform_name AS
    SELECT r.id AS ref_id, CASE
             WHEN r.receiver IS NULL THEN r.name
             WHEN substr(r.receiver, 1, 1) = '$' THEN NULL
             ELSE ltrim(r.receiver, '\\') END AS written,
           CASE
             WHEN r.receiver IS NULL THEN json_extract(r.meta, '$.qualified') IS NULL
             ELSE instr(r.receiver, '\\') = 0 END AS importable,
           NULL AS target
      FROM refs r JOIN _target_files t ON t.file_id = r.file_id
     WHERE r.resolved_symbol IS NULL
       AND json_extract(r.meta, '$.runtime') IS NULL
  `);
  raw.exec(`DELETE FROM _platform_name WHERE written IS NULL`);
  raw.exec(`CREATE UNIQUE INDEX _platform_name_ref ON _platform_name(ref_id)`);
  raw.exec(`
    UPDATE _platform_name SET target = (
      SELECT ltrim(b.target_qname, '\\') FROM _chain c
        JOIN bindings b ON b.scope_id = c.scope_id AND b.local_name = _platform_name.written AND b.kind = 'use'
       WHERE c.ref_id = _platform_name.ref_id AND b.target_qname IS NOT NULL
       ORDER BY c.depth LIMIT 1)
     WHERE importable
  `);
}

/**
 * References the platform answers, once every rung has had its turn.
 *
 * Only what is still unresolved, so a repository's own declaration of a name --
 * a polyfill, a test double -- always wins. A bare call matches a platform
 * function and a class reference a platform class; a static call on a platform
 * class names that class's member. A namespace-qualified name is someone else's.
 * Records `$.platform` with the leaf's qualified name and kind.
 */
export function markPlatform(raw: Raw): number {
  buildPlatformNames(raw);
  raw.exec(`DROP TABLE IF EXISTS _platform_ref`);
  raw.exec(`
    CREATE TEMP TABLE _platform_ref AS
    SELECT r.id AS ref_id, p.platform AS platform,
           CASE WHEN r.receiver IS NULL THEN p.name ELSE p.name || '::' || r.name END AS qname,
           CASE WHEN r.receiver IS NULL THEN p.kind ELSE 'method' END AS kind
      FROM _platform_name n
      JOIN refs r  ON r.id = n.ref_id
      JOIN files f ON f.id = r.file_id
      JOIN _platform p ON p.lang = f.lang AND p.name = COALESCE(n.target, n.written)
     WHERE (n.target IS NOT NULL OR r.receiver IS NOT NULL OR json_extract(r.meta, '$.qualified') IS NULL
            OR ltrim(json_extract(r.meta, '$.qualified'), '\\') = r.name)
       AND (n.target IS NOT NULL OR json_extract(r.meta, '$.external') IS NULL)
       AND CASE
             WHEN r.receiver IS NOT NULL THEN r.role = 'call' AND p.kind != 'function'
             WHEN r.role = 'call' THEN p.kind = 'function'
             ELSE r.role IN ('new', 'extends', 'implements', 'return-type') AND p.kind != 'function'
           END
  `);
  raw.exec(`CREATE UNIQUE INDEX _platform_ref_id ON _platform_ref(ref_id)`);
  raw.exec(`
    UPDATE refs SET meta = json_set(meta, '$.platform',
      json_object('id', (SELECT platform FROM _platform_ref p WHERE p.ref_id = refs.id),
                  'qname', (SELECT qname FROM _platform_ref p WHERE p.ref_id = refs.id),
                  'kind', (SELECT kind FROM _platform_ref p WHERE p.ref_id = refs.id)))
     WHERE id IN (SELECT ref_id FROM _platform_ref)
  `);
  return count(raw, `SELECT count(*) c FROM _platform_ref`);
}

/**
 * Edges from the calling symbol to each platform leaf it calls or constructs.
 *
 * The leaf has no row in `symbols`: its id, `platform:<id>:<qname>`, is the
 * whole node, and the edge's meta carries its kind and call sites. Kept out of
 * the control kinds, so flows and clusters -- which are about this repository's
 * own code -- are unchanged; traces render it as a leaf.
 */
export function buildPlatformEdges(raw: Raw): void {
  raw.exec(`
    INSERT INTO edges (src, dst, type, confidence, weight, meta)
    SELECT o.symbol_id AS src,
           'platform:' || p.platform || ':' || p.qname AS dst,
           '${PLATFORM_EDGE}', 0.9, COUNT(*),
           json_object('kind', p.kind, 'qname', p.qname, 'role', MIN(r.role), 'call_sites', json_group_array(
             json_object('path', f.path, 'line', r.line, 'col', r.col, 'off', r.off)))
      FROM _platform_ref p
      JOIN refs r  ON r.id = p.ref_id AND r.role IN ('call', 'new')
      JOIN files f ON f.id = r.file_id
      JOIN _scope_owner o ON o.scope_id = r.scope_id
     GROUP BY o.symbol_id, p.platform, p.qname
    ON CONFLICT(src, dst, type) DO UPDATE SET weight = weight + excluded.weight
  `);
}
