import type { PlatformDeclarations } from './platform.ts';
import type { Raw } from './sql.ts';

/** Which package each file belongs to; the empty name is the code around them. */
function buildPackages(raw: Raw, platforms: readonly PlatformDeclarations[] | undefined): void {
  raw.exec(
    `DROP TABLE IF EXISTS _package; CREATE TEMP TABLE _package (file_id INTEGER PRIMARY KEY, name TEXT NOT NULL)`,
  );
  const insert = raw.prepare(`INSERT OR IGNORE INTO _package VALUES (?, ?)`);
  for (const { packageDirs, language } of platforms ?? []) {
    if (!packageDirs) continue;
    const inPackage = new RegExp(`^(?:.*?/)??(?:${packageDirs.join('|')})/[^/]+(?=/)`);
    for (const file of raw.prepare(`SELECT id, path FROM files WHERE lang = ?`).all(language) as {
      id: number;
      path: string;
    }[]) {
      insert.run(file.id, inPackage.exec(file.path)?.[0] ?? '');
    }
  }
}

/** Which packages mention another one, and which share a global variable. */
function buildRelated(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _related`);
  raw.exec(`
    CREATE TEMP TABLE _related AS
    SELECT DISTINCT a.name AS src, b.name AS dst
      FROM refs r
      JOIN _package a ON a.file_id = r.file_id
      JOIN symbols s  ON s.id = r.resolved_symbol
      JOIN _package b ON b.file_id = s.file_id AND b.name <> a.name
     WHERE r.confidence >= 0.5
       AND (r.receiver IS NULL OR r.receiver NOT GLOB '*[^A-Za-z0-9_\\]*')
       -- A plugin's copy of a platform function says nothing about its callers.
       AND r.name NOT IN (SELECT name FROM _platform)
  `);
  // `global $shop;` reads what another plugin put there.
  raw.exec(`DROP TABLE IF EXISTS _shared`);
  raw.exec(`
    CREATE TEMP TABLE _shared AS
    SELECT DISTINCT a.name AS src, b.name AS dst, g.local_name AS variable
      FROM symbols s, json_each(s.meta, '$.globalWrites') w
      JOIN _package b ON b.file_id = s.file_id
      JOIN bindings g ON g.local_name = w.value AND g.kind = 'global'
      JOIN scopes sc  ON sc.id = g.scope_id
      JOIN _package a ON a.file_id = sc.file_id AND a.name <> b.name
     WHERE s.kind = 'file' AND json_type(s.meta, '$.globalWrites') = 'array'
  `);
}

/**
 * A method found by name alone, in a plugin this one never mentions.
 *
 * `$response->get_error_message()` in one plugin reached the only
 * `get_error_message` in the repository, which belonged to another plugin. An
 * add-on does call methods of the plugin it extends, and it names that plugin's
 * classes or functions somewhere too. Without such a mention the guess is dropped.
 *
 * Returns which packages mention which, for noticing that an update changed it.
 */
export function dropUnrelatedGuesses(
  raw: Raw,
  platforms: readonly PlatformDeclarations[] | undefined,
): string {
  buildPackages(raw, platforms);
  buildRelated(raw);
  raw.exec(`
    UPDATE refs SET resolved_symbol = NULL, confidence = 0 WHERE id IN (
      SELECT r.id FROM refs r
        JOIN _target_files t ON t.file_id = r.file_id
        JOIN _package a ON a.file_id = r.file_id
        JOIN symbols s  ON s.id = r.resolved_symbol
        JOIN _package b ON b.file_id = s.file_id AND b.name <> a.name
       WHERE r.role = 'call' AND r.receiver IS NOT NULL AND r.confidence <= 0.6
         AND NOT EXISTS (SELECT 1 FROM _related k WHERE k.src = a.name AND k.dst = b.name)
         AND NOT EXISTS (SELECT 1 FROM _shared k WHERE k.src = a.name AND k.dst = b.name AND k.variable = r.receiver))
  `);
  return JSON.stringify(
    raw
      .prepare(
        `SELECT src, dst, NULL AS variable FROM _related UNION SELECT * FROM _shared ORDER BY src, dst, variable`,
      )
      .all(),
  );
}
