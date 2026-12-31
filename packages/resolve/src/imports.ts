import { type Raw, applyPass, count } from './sql.ts';

/**
 * The file each import binding's specifier names.
 *
 * Recorded before binding resolution, so a name can be looked up *in the module
 * it was imported from* rather than anywhere in the repository. This is the
 * difference between import resolution and name matching, and in a monorepo it
 * is the difference between a right answer and a confident wrong one.
 */
export function resolveImportedFiles(raw: Raw, locate: SpecifierResolver): void {
  raw.exec(`DROP TABLE IF EXISTS _modfile`);
  raw.exec(
    `CREATE TEMP TABLE _modfile (rid INTEGER PRIMARY KEY, file_id INTEGER NOT NULL, name TEXT NOT NULL)`,
  );

  const rows = raw
    .prepare(
      `SELECT b.rowid AS rid, b.source_module AS module, f.path AS path, b.local_name AS local, COALESCE(b.target_qname, b.local_name) AS name
         FROM bindings b
         JOIN scopes sc ON sc.id = b.scope_id
         JOIN files f   ON f.id = sc.file_id
        -- A PHP use names a namespace, which is no file even where a folder of that name holds an index.php.
        WHERE b.kind = 'import' AND b.source_module IS NOT NULL AND b.target_symbol IS NULL`,
    )
    .all() as { rid: number; module: string; path: string; local: string; name: string }[];

  const fileId = raw.prepare(`SELECT id FROM files WHERE path = ?`);
  // `export { openBlock as o }` is stored as `=o`: what the file calls `o` itself is something else.
  // `export { default } from './edit'` keeps the name, for the next file to answer.
  const exported =
    raw.prepare(`SELECT iif(b.local_name = 'default', 'default', b.target_qname) AS name FROM scopes sc JOIN bindings b ON b.scope_id = sc.id
                                 WHERE sc.file_id = ?1 AND sc.kind = 'file' AND b.local_name IN ('=' || ?2, iif(?2 = 'default', 'default', NULL))`);
  const insert = raw.prepare(`INSERT OR IGNORE INTO _modfile (rid, file_id, name) VALUES (?, ?, ?)`);
  for (const row of rows) {
    const target = locate(row.module, row.path);
    if (target === null || target === row.path) continue;
    const id = fileId.get(target) as { id: number } | null;
    if (!id) continue;
    const own = (exported.get(id.id, row.name) as { name: string } | undefined)?.name;
    insert.run(row.rid, id.id, own ?? (row.name === 'default' ? row.local : row.name));
  }
}

/**
 * `from app.api import helpers` then `helpers.run()`: when the import names a
 * file and not something declared in one, its members are what that file
 * declares or imports.
 */
export function resolveModuleMembers(raw: Raw, locate: SpecifierResolver): void {
  raw.exec(`DROP TABLE IF EXISTS _module_name`);
  raw.exec(
    `CREATE TEMP TABLE _module_name (scope_id INTEGER NOT NULL, receiver TEXT NOT NULL, file_id INTEGER NOT NULL, PRIMARY KEY (scope_id, receiver))`,
  );
  const rows = raw
    .prepare(
      `
    SELECT DISTINCT b.scope_id AS scope, c.receiver, b.local_name AS name, b.target_qname AS target, b.source_module AS module, f.path
      FROM (SELECT DISTINCT scope_id, receiver, substr(receiver, 1, instr(receiver || '.', '.') - 1) AS head FROM _receiver_chain) c
      CROSS JOIN bindings b ON b.scope_id = c.scope_id AND b.local_name = c.head
      JOIN scopes sc ON sc.id = b.scope_id
      JOIN files f   ON f.id = sc.file_id AND (f.lang = 'python' OR b.target_qname IS NULL)
     WHERE b.kind = 'import' AND b.source_module IS NOT NULL AND b.target_symbol IS NULL
  `,
    )
    .all() as {
    scope: number;
    receiver: string;
    name: string;
    target: string | null;
    module: string;
    path: string;
  }[];
  const fileId = raw.prepare(`SELECT id FROM files WHERE path = ?`);
  const insert = raw.prepare(`INSERT OR IGNORE INTO _module_name VALUES (?, ?, ?)`);
  for (const row of rows) {
    // The receiver spells the rest of the path: `import a.b` binds `a` alone.
    const from =
      row.target === row.module || row.target === null
        ? row.module
        : `${row.module}${row.module.endsWith('.') ? '' : '.'}${row.target}`;
    const path = locate(`${from}${row.receiver.slice(row.name.length)}`, row.path);
    const file = path === null ? null : (fileId.get(path) as { id: number } | null);
    if (file) insert.run(row.scope, row.receiver, file.id);
  }
  applyPass(
    raw,
    `
    SELECT c.ref_id AS ref_id, COALESCE(s.id, b.target_symbol) AS sym, MIN(c.depth) AS d
      FROM _module_name m
      JOIN _receiver_chain c ON c.scope_id = m.scope_id AND c.receiver = m.receiver
      JOIN refs r   ON r.id = c.ref_id AND r.resolved_symbol IS NULL
      JOIN scopes f ON f.file_id = m.file_id AND f.kind = 'file'
      LEFT JOIN _sym s     ON s.scope_id = f.id AND s.name = r.name AND s.klass IN ('function', 'type')
      LEFT JOIN bindings b ON b.scope_id = f.id AND b.local_name = r.name
     WHERE COALESCE(s.id, b.target_symbol) IS NOT NULL
       -- A parameter or local of that name, nearer than the import, is not the module.
       AND NOT EXISTS (SELECT 1 FROM _receiver_chain n JOIN bindings x ON x.scope_id = n.scope_id AND x.local_name = n.receiver
                        WHERE n.ref_id = c.ref_id AND n.depth < c.depth)
     GROUP BY c.ref_id
  `,
    0.95,
  );
}

/**
 * Which import specifiers name something outside this repository.
 *
 * "Not relative" is not the same as "not ours". A Python package imports its
 * own modules absolutely -- `from fastapi.testclient import TestClient` inside
 * fastapi is first-party code -- so treating every bare specifier as a
 * dependency would refuse to resolve a repository's own imports, which cost
 * fastapi 14 points of coverage when it was written that way.
 *
 * The test is the file tree: a specifier whose leading segment matches a
 * top-level directory or module in the index is first-party, whatever syntax
 * imported it. Except in JavaScript, where `storybook/test` is always a package,
 * even in a repository with a `storybook/test` folder.
 */
export function buildExternalModules(
  raw: Raw,
  moduleMap:
    | readonly { readonly prefix: string; readonly directory: string; readonly sourceRoot?: string }[]
    | undefined,
): void {
  const head = (module: string) => module.split(/[./\\]/)[0] ?? module;

  const own = new Set<string>();
  for (const row of raw.prepare(`SELECT DISTINCT path FROM files`).all() as { path: string }[]) {
    const first = row.path.split('/')[0] ?? '';
    // A top-level file contributes its module name; a directory contributes its own.
    own.add(first.includes('.') ? first.slice(0, first.lastIndexOf('.')) : first);
  }

  // A prefix the repository's own configuration maps to a directory is
  // first-party by declaration, whatever its leading segment looks like: `@/`
  // and `App\` name no directory, and the file tree test alone calls both
  // dependencies.
  const mapped = (module: string): string | null => {
    for (const entry of moduleMap ?? []) {
      if (entry.prefix && module.startsWith(entry.prefix)) {
        return `${entry.directory}${module.slice(entry.prefix.length)}`;
      }
    }
    return null;
  };

  raw.exec(`DROP TABLE IF EXISTS _extmod`);
  raw.exec(`CREATE TEMP TABLE _extmod (module TEXT PRIMARY KEY)`);
  const insert = raw.prepare(`INSERT OR IGNORE INTO _extmod (module) VALUES (?)`);

  const modules = raw
    .prepare(
      `SELECT b.source_module AS m, max(f.lang IN ('python', 'php')) AS by_path FROM bindings b JOIN scopes sc ON sc.id = b.scope_id
      JOIN files f ON f.id = sc.file_id WHERE b.source_module IS NOT NULL GROUP BY b.source_module`,
    )
    .all() as { m: string; by_path: number }[];
  for (const { m, by_path } of modules) {
    if (m.startsWith('.')) continue;
    const rewritten = mapped(m);
    if (rewritten !== null && (rewritten === '' || own.has(head(rewritten)))) continue;
    if (by_path && own.has(head(m))) continue;
    insert.run(m);
  }
}

export type SpecifierResolver = (module: string, from: string) => string | null;

/**
 * Which file a specifier names, if the index holds it.
 *
 * `../config.js` from `cli/node/src/backend/base.ts` is `cli/node/src/config.ts`
 * -- a fact, and until this existed the resolver answered that import by looking
 * for *any* symbol called `Mem0Config`, which in a monorepo found one in an
 * unrelated package. 226 of 1,927 resolved import bindings in one repository
 * pointed at the wrong file, at confidence 0.95.
 *
 * Three shapes: relative (`./x`, `..x`), aliased through the repository's own
 * config (`@/libs/utils`), and first-party absolute (`app.client`). Only exact
 * hits against indexed paths count, so a candidate that guesses wrong matches
 * nothing rather than answering wrongly. An extension this does not know costs a
 * missed link, never a false one.
 */
export function specifierResolver(
  raw: Raw,
  moduleMap:
    | readonly { readonly prefix: string; readonly directory: string; readonly sourceRoot?: string }[]
    | undefined,
): SpecifierResolver {
  const paths = new Set<string>();
  for (const row of raw.prepare(`SELECT path FROM files`).all() as { path: string }[]) paths.add(row.path);

  const EXTENSIONS = ['.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.php'];
  // Only a real extension is stripped. `fastapi.openapi.docs` mapped through a
  // package root arrives here as `fastapi/openapi.docs`, and treating `.docs` as
  // an extension invented `fastapi/openapi/__init__.py` -- a file that exists,
  // does not declare the name, and stopped the import rung dead. A dot that is
  // not an extension is part of the name.
  const stemOf = (base: string): string => {
    const dot = base.lastIndexOf('.');
    if (dot < 0) return base;
    return EXTENSIONS.includes(base.slice(dot).toLowerCase()) ? base.slice(0, dot) : base;
  };
  const hit = (base: string): string | null => {
    const stem = stemOf(base);
    const candidates = [
      base,
      ...EXTENSIONS.flatMap((e) => [`${stem}${e}`, `${stem}/__init__${e}`, `${stem}/index${e}`]),
    ];
    for (const candidate of candidates) if (paths.has(candidate)) return candidate;
    return null;
  };

  return (module: string, from: string): string | null => {
    if (module.startsWith('.')) {
      const base = resolveRelative(from, module);
      return base === null ? null : hit(base);
    }

    // An alias the repository declared. Prefer the deepest configuration root
    // containing the importing file, so repeated monorepo aliases stay local.
    const applicable = (moduleMap ?? [])
      .filter((entry) => entry.prefix && module.startsWith(entry.prefix))
      .filter((entry) => !entry.sourceRoot || from.startsWith(entry.sourceRoot))
      .sort((a, b) => (b.sourceRoot?.length ?? 0) - (a.sourceRoot?.length ?? 0));
    for (const entry of applicable) {
      const found = hit(`${entry.directory}${module.slice(entry.prefix.length)}`);
      if (found) return found;
    }

    // Only Python reads a bare name as a path.
    if (!/\.pyi?$/.test(from)) return null;
    return hit(module.replace(/\./g, '/').replace(/\\/g, '/'));
  };
}

/**
 * An import of a first-party module that re-exports from a dependency.
 *
 * `from fastapi.testclient import TestClient` inside fastapi is first-party by
 * every test there is -- and `fastapi/testclient.py` is one line,
 * `from starlette.testclient import TestClient`. The definition is in starlette,
 * the index does not hold it, and until now the reference sat in the unknown
 * tier as though the resolver had fumbled it.
 *
 * The chase is one hop, and only through an import the *same name*: the module
 * a specifier names is looked up as an actual indexed file, so a candidate path
 * that guesses wrong simply matches nothing. Deeper chains stay unresolved
 * rather than being followed on thinner evidence.
 */
export function followReexports(raw: Raw, locate: SpecifierResolver): void {
  raw.exec(`DROP TABLE IF EXISTS _reexport`);
  raw.exec(`
    CREATE TEMP TABLE _reexport (scope_id INTEGER NOT NULL, local_name TEXT NOT NULL, module TEXT NOT NULL,
      PRIMARY KEY (scope_id, local_name))
  `);

  const fileFor = locate;

  const rows = raw
    .prepare(
      `SELECT b.rowid AS rid, b.scope_id AS scope_id, b.local_name AS local_name,
              b.source_module AS module, f.path AS path
         FROM bindings b
         JOIN scopes sc ON sc.id = b.scope_id
         JOIN files f   ON f.id = sc.file_id
        WHERE b.source_module IS NOT NULL
          AND b.target_symbol IS NULL
          AND b.kind IN ('import','use')
          AND b.source_module NOT IN (SELECT module FROM _extmod)`,
    )
    .all() as { rid: number; scope_id: number; local_name: string; module: string; path: string }[];

  const lookup = raw.prepare(
    `SELECT b.source_module AS module
       FROM bindings b
       JOIN scopes sc ON sc.id = b.scope_id
       JOIN files f   ON f.id = sc.file_id
      WHERE f.path = ? AND b.local_name = ? AND b.kind IN ('import','use')
        AND b.source_module IN (SELECT module FROM _extmod)
      LIMIT 1`,
  );
  const insert = raw.prepare(
    `INSERT OR IGNORE INTO _reexport (scope_id, local_name, module) VALUES (?, ?, ?)`,
  );

  for (const row of rows) {
    const file = fileFor(row.module, row.path);
    if (file === null || file === row.path) continue;
    const hop = lookup.get(file, row.local_name) as { module: string } | null;
    if (hop) insert.run(row.scope_id, row.local_name, hop.module);
  }
}

/**
 * `from .models import User` in `pkg/service.py` means `pkg/models`.
 *
 * Python writes depth as leading dots and JavaScript as `./` and `../`, and the
 * two are told apart by what follows the dots: a separator, or a name.
 */
function resolveRelative(from: string, specifier: string): string | null {
  const segments = from.split('/');
  segments.pop();

  const dots = /^\.+/.exec(specifier)?.[0].length ?? 0;
  if (dots === 0) return null;
  let rest = specifier.slice(dots);

  if (rest.startsWith('/')) {
    // `./x`, `../../x`: one level up per dot beyond the first pair.
    let up = dots - 1;
    rest = rest.slice(1);
    while (rest.startsWith('../')) {
      up += 1;
      rest = rest.slice(3);
    }
    for (let i = 0; i < up; i++) segments.pop();
  } else {
    // `.client`, `..pkg.mod`: one level up per dot beyond the first.
    for (let i = 1; i < dots; i++) segments.pop();
    rest = rest.replace(/\./g, '/');
  }

  return [...segments, rest].filter((s) => s !== '').join('/');
}

/**
 * References whose target lives in a dependency.
 *
 * `BaseModel()` after `from pydantic import BaseModel` has no definition in the
 * repository and never will: the answer is "pydantic", not "unknown". Without
 * this, a repository that leans on its dependencies looks like a resolver
 * failure -- fastapi reports 43% of its references as blind spots, and every
 * one of them is an import.
 *
 * The evidence is the import statement itself, not a guess. A *relative*
 * specifier is deliberately excluded: `from .models import User` names a file
 * that should be in the index, so failing to resolve it is a real gap and must
 * keep showing up as one.
 */
export function markExternal(raw: Raw): number {
  raw.exec(`
    UPDATE refs SET meta = json_set(meta, '$.external', (
      SELECT COALESCE(
               (SELECT x.module FROM _reexport x
                 WHERE x.scope_id = b.scope_id AND x.local_name = b.local_name),
               b.source_module)
        FROM _chain c
        JOIN bindings b ON b.scope_id = c.scope_id
                       AND b.local_name = COALESCE(refs.receiver, refs.name)
       WHERE c.ref_id = refs.id
         AND b.kind IN ('import','use')
         AND b.target_symbol IS NULL
         AND (b.source_module IN (SELECT module FROM _extmod)
              OR EXISTS (SELECT 1 FROM _reexport x
                          WHERE x.scope_id = b.scope_id AND x.local_name = b.local_name))
       ORDER BY c.depth LIMIT 1
    ))
    WHERE resolved_symbol IS NULL
      AND file_id IN (SELECT file_id FROM _target_files)
      AND EXISTS (
        SELECT 1 FROM _chain c
          JOIN bindings b ON b.scope_id = c.scope_id
                         AND b.local_name = COALESCE(refs.receiver, refs.name)
         WHERE c.ref_id = refs.id
           AND b.kind IN ('import','use')
           AND b.target_symbol IS NULL
           AND (b.source_module IN (SELECT module FROM _extmod)
                OR EXISTS (SELECT 1 FROM _reexport x
                            WHERE x.scope_id = b.scope_id AND x.local_name = b.local_name))
      )
  `);
  // What this pass marked, not what carries the key: every sibling pass counts
  // its own temp table, and counting the column instead made the number both
  // repository-wide under a scoped relink and inclusive of the typed-receiver
  // pass's marks from an earlier run.
  return count(
    raw,
    `SELECT count(*) c FROM refs
      WHERE json_extract(meta, '$.external') IS NOT NULL
        AND file_id IN (SELECT file_id FROM _target_files)`,
  );
}
