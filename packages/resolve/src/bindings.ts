import type { PlatformDeclarations } from './platform.ts';
import { MAX_CHAIN_DEPTH, type Raw, applyBindingPass, count } from './sql.ts';

/** One hop through each barrel: a name it binds, a star naming a file, a star naming another barrel. */
function followOneBarrel(raw: Raw): void {
  // `export { AuthError } from './base'` -- the barrel binds the name itself.
  applyBindingPass(
    raw,
    `
    SELECT b.rowid AS rid, MIN(re.target_symbol) AS sym
      FROM bindings b
      JOIN _modfile m  ON m.rid = b.rowid
      JOIN scopes bsc  ON bsc.file_id = m.file_id AND bsc.kind = 'file'
      JOIN bindings re ON re.scope_id = bsc.id
                      AND re.local_name = m.name
                      AND re.target_symbol IS NOT NULL
     WHERE b.target_symbol IS NULL
     GROUP BY b.rowid
  `,
  );

  // `export * from './base'` -- the barrel names a module, and the symbol is
  // declared there.
  applyBindingPass(
    raw,
    `
    SELECT b.rowid AS rid, MIN(s.id) AS sym
      FROM bindings b
      JOIN _modfile m   ON m.rid = b.rowid
      JOIN scopes bsc   ON bsc.file_id = m.file_id AND bsc.kind = 'file'
      JOIN bindings star ON star.scope_id = bsc.id AND star.local_name LIKE '*%'
      JOIN _modfile sm  ON sm.rid = star.rowid
      JOIN symbols s    ON s.file_id = sm.file_id
                       AND s.name = m.name AND ${IMPORTABLE}
     WHERE b.target_symbol IS NULL
     GROUP BY b.rowid
  `,
  );

  // A star pointing at another barrel. The recursive pass above handles deep
  // chains; this remains as the cheap common-case propagation step.
  applyBindingPass(
    raw,
    `
    SELECT b.rowid AS rid, MIN(re.target_symbol) AS sym
      FROM bindings b
      JOIN _modfile m    ON m.rid = b.rowid
      JOIN scopes bsc    ON bsc.file_id = m.file_id AND bsc.kind = 'file'
      JOIN bindings star ON star.scope_id = bsc.id AND star.local_name LIKE '*%'
      JOIN _modfile sm   ON sm.rid = star.rowid
      JOIN scopes ssc    ON ssc.file_id = sm.file_id AND ssc.kind = 'file'
      JOIN bindings re   ON re.scope_id = ssc.id
                        AND re.local_name = m.name
                        AND re.target_symbol IS NOT NULL
     WHERE b.target_symbol IS NULL
     GROUP BY b.rowid
  `,
  );
}

/**
 * An import of a barrel: a file that declares nothing and re-exports everything.
 *
 * `import { AuthError } from './backend'` where `backend/index.ts` is one line,
 * `export * from './base'`. The name is not declared in the file the import
 * names, so the pass above finds nothing, and before this the answer came from
 * matching the bare name across the repository -- right when the name happened
 * to be unique, and confidently wrong when it did not. 151 references in one
 * repository were resolving that way.
 *
 * Barrel chains are followed to convergence, with the ordinary chain-depth
 * guard protecting malformed cycles.
 *
 * Both shapes: a named re-export is a binding of that name in the barrel, and a
 * star re-export names a module to look in. Python's `__init__.py` produces the
 * first shape already, which is why that case worked before this existed.
 */
function followBarrels(raw: Raw): void {
  // Follow star barrels as a graph, then resolve either a declaration in the
  // reached file or a named re-export whose own binding already has a target.
  applyBindingPass(
    raw,
    `
    WITH RECURSIVE reachable(rid, file_id, depth) AS (
      SELECT b.rowid, m.file_id, 0
        FROM bindings b JOIN _modfile m ON m.rid = b.rowid
       WHERE b.target_symbol IS NULL
      UNION
      SELECT r.rid, sm.file_id, r.depth + 1
        FROM reachable r
        JOIN scopes sc ON sc.file_id = r.file_id AND sc.kind = 'file'
        JOIN bindings star ON star.scope_id = sc.id AND star.local_name LIKE '*%'
        JOIN _modfile sm ON sm.rid = star.rowid
       WHERE r.depth < ${MAX_CHAIN_DEPTH}
    ), answers AS (
      SELECT b.rid AS rid, s.id AS sym
        FROM _modfile b JOIN reachable r ON r.rid = b.rid
        JOIN symbols s ON s.file_id = r.file_id
                      AND s.name = b.name AND ${IMPORTABLE}
      UNION ALL
      SELECT b.rid AS rid, named.target_symbol AS sym
        FROM _modfile b JOIN reachable r ON r.rid = b.rid
        JOIN scopes sc ON sc.file_id = r.file_id AND sc.kind = 'file'
        JOIN bindings named ON named.scope_id = sc.id
                           AND named.local_name = b.name
                           AND named.target_symbol IS NOT NULL
    )
    SELECT rid, MIN(sym) AS sym FROM answers GROUP BY rid HAVING count(DISTINCT sym) = 1
  `,
  );

  // Each round can resolve one more barrel in a chain. Stop at convergence;
  // the hard bound is only a cycle/pathology guard, not a semantic depth limit.
  for (let hop = 0; hop < MAX_CHAIN_DEPTH; hop++) {
    const before = count(raw, `SELECT count(*) c FROM bindings WHERE target_symbol IS NOT NULL`);
    followOneBarrel(raw);
    const after = count(raw, `SELECT count(*) c FROM bindings WHERE target_symbol IS NOT NULL`);
    if (after === before) break;
  }
}

/**
 * Resolve what each binding points at.
 *
 * A parameter type is written as the source spells it -- `Service`, not
 * `B\Service`. Resolving the binding itself first is what makes typed-receiver
 * lookup correct; without it every typed receiver silently misses.
 */
/**
 * Whether a binding may be satisfied by a repository symbol of that bare name.
 *
 * `from pydantic import BaseModel` states where BaseModel comes from, and it is
 * not this repository -- so a local class of the same name is not the target,
 * however unique the name is. A relative specifier names a file that should be
 * indexed, so it stays eligible. A binding whose target is already qualified
 * (PHP's `use App\\Models\\User`) carries its own path and matches on that.
 */
export const IN_REPO_BINDING = `(
  b.source_module IS NULL
  OR b.source_module NOT IN (SELECT module FROM _extmod)
  OR b.target_qname LIKE '%\\%' OR b.target_qname LIKE '%.%' OR b.target_qname LIKE '%/%'
)`;

/** An import names what a module declares at its top, never a member of a class or something inside a function. */
const IMPORTABLE = `s.qname NOT LIKE '%.%' AND s.qname NOT LIKE '%::%' AND s.scope_id NOT IN (SELECT id FROM scopes WHERE kind = 'function')`;

/**
 * Whether a binding may fall through to matching its name across the repository.
 *
 * It may not, once the import says which file to look in. If the named file does
 * not declare the name -- a barrel that re-exports, a `.json` import, a module
 * whose file type is not indexed -- then the honest answer is silence, and the
 * name passes below would answer with a same-named symbol from an unrelated
 * package. That is how `import { AuthError } from './backend/index.js'` reached
 * a class in another product's directory.
 *
 * The same holds for any relative specifier, resolved or not: `./config.js`
 * names one file, and if it is not in the index that is a gap to report rather
 * than a name to guess at. And `default` is every module's own, so it says
 * nothing without its file.
 */
export const NAME_FALLBACK_ALLOWED = `(
  b.source_module IS NULL
  OR (b.source_module NOT LIKE '.%' AND b.target_qname IS NOT 'default' AND b.rowid NOT IN (SELECT rid FROM _modfile))
)`;

/**
 * What a global holds, from wherever the repository says so.
 *
 * `global $wp_styles;` states that the name is not a local and nothing more.
 * WordPress states the type once, in `wp_styles()`:
 * `global $wp_styles; ... $wp_styles = new WP_Styles();` -- one function out of
 * the 88 that declare it. Carried across, `$wp_styles->reset()` in
 * script-loader.php stops being one of six classes that declare `reset`.
 *
 * A typed assignment at the top level of a file states the same thing: that
 * scope *is* the global one. A plugin's main file creating its instance with
 * `$plug = new Plug();` and every other file reading it through `global $plug;`
 * is the common shape.
 *
 * Where a global lives decides who may read it. Files that are not modules
 * share one namespace per interop group; a module's globals are its own top
 * level, so a Python `global store` reads only its own file's `store`, never a
 * same-named name in a script of another language.
 *
 * Only when every statement agrees on one class. Agreement is on the resolved
 * class, so `new Plug` under a `use` and `new \App\Plug` agree; a type the index
 * does not hold still counts as a statement, so `new Known` here and `new
 * Vendor` there disagree rather than electing `Known`. Two different classes
 * and the global stays untyped, which is the same rule a local gets. A write
 * that states no type (`make()`, `$this`, a loop variable) is a statement too,
 * and one this cannot read: the packs list those names separately, and any one
 * of them leaves the global untyped. A `global $x;` declaration writes nothing
 * and is no such statement.
 *
 * A row exists for every global the repository *assigns*, typed or not: the
 * packs list each file's global writes (any right-hand side) on its file
 * symbol. A global with no row is never assigned here, and is left to the
 * runtime by markUntypedGlobalReceivers.
 *
 * A global the platform sets, like WordPress's `$wpdb`, holds the platform's
 * class unless the repository states another one.
 */
export function typeGlobals(raw: Raw, platforms: readonly PlatformDeclarations[]): void {
  raw.exec(`DROP TABLE IF EXISTS _globaltype`);
  raw.exec(`
    CREATE TEMP TABLE _globaltype AS
    WITH facts AS (
      SELECT sc.file_id AS file_id, b.local_name AS name, b.target_qname AS type, b.target_symbol AS sym,
             0 AS unknown
        FROM bindings b
        JOIN scopes sc ON sc.id = b.scope_id
       WHERE b.target_qname IS NOT NULL
         AND (b.kind = 'global' OR (b.kind = 'assign' AND sc.kind IN ('file', 'namespace')))
       UNION ALL
      SELECT s.file_id, w.value, NULL, NULL, 0
        FROM symbols s, json_each(s.meta, '$.globalWrites') w
       WHERE s.kind = 'file' AND json_type(s.meta, '$.globalWrites') = 'array'
       UNION ALL
      SELECT s.file_id, w.value, NULL, NULL, 1
        FROM symbols s, json_each(s.meta, '$.untypedGlobalWrites') w
       WHERE s.kind = 'file' AND json_type(s.meta, '$.untypedGlobalWrites') = 'array'
    ),
    keyed AS (
      SELECT fg.grp AS grp,
             CASE WHEN fg.is_module = 1 THEN f.file_id END AS home,
             f.name AS name, f.sym AS sym,
             CASE WHEN f.type IS NOT NULL THEN COALESCE(f.sym, 'unindexed:' || f.type)
                  WHEN f.unknown = 1 THEN 'unknown' END AS k
        FROM facts f
        JOIN _filegrp fg ON fg.file_id = f.file_id
    )
    SELECT grp, home, name,
           CASE WHEN count(DISTINCT k) = 1 THEN MIN(sym) END AS sym
      FROM keyed
     GROUP BY grp, home, name
  `);
  raw.exec(`ALTER TABLE _globaltype ADD COLUMN type TEXT`);
  raw.exec(
    `UPDATE _globaltype SET type = (SELECT qname FROM symbols WHERE id = _globaltype.sym) WHERE sym IS NOT NULL`,
  );
  raw.exec(`CREATE INDEX _globaltype_name ON _globaltype(name, grp, home)`);
  for (const platform of platforms) {
    for (const [name, type] of Object.entries(platform.globals ?? {})) {
      raw.prepare(`DELETE FROM _globaltype WHERE name = ? AND home IS NULL AND sym IS NULL`).run(name);
      raw
        .prepare(
          `
        INSERT INTO _globaltype (grp, name, type)
        SELECT l.grp, ?, ? FROM _langgroup l
         WHERE l.lang = ? AND NOT EXISTS (SELECT 1 FROM _globaltype g WHERE g.name = ? AND g.grp = l.grp AND g.home IS NULL)
      `,
        )
        .run(name, type, platform.language, name);
    }
  }
}

export function resolveBindings(raw: Raw): void {
  for (let round = 0; round < MAX_CHAIN_DEPTH; round++) {
    const before = count(raw, `SELECT count(*) c FROM bindings WHERE target_symbol IS NOT NULL`);
    resolveBindingRound(raw);
    const after = count(raw, `SELECT count(*) c FROM bindings WHERE target_symbol IS NOT NULL`);
    if (after === before) break;
  }
}

/**
 * The module the import names, first. A symbol of that name *in that file* is
 * an answer; the same name anywhere in the repository is a guess.
 */
function resolveImportedNames(raw: Raw): void {
  applyBindingPass(
    raw,
    `
    SELECT b.rowid AS rid, MIN(s.id) AS sym
      FROM bindings b
      JOIN _modfile m ON m.rid = b.rowid
      JOIN symbols s  ON s.file_id = m.file_id
                     AND s.name = m.name AND ${IMPORTABLE}
     WHERE b.target_symbol IS NULL
     GROUP BY b.rowid
  `,
  );

  followBarrels(raw);
}

/** A type annotation, through what its file imports or the namespace it is written in. */
function resolveTypesInScope(raw: Raw): void {
  // A type annotation naming an imported alias inherits that import's actual
  // target, including JS/TS interop. A same-name global is weaker evidence.
  applyBindingPass(
    raw,
    `
    SELECT b.rowid rid,u.target_symbol sym,MIN(c.depth) d FROM bindings b
    JOIN _sc c ON c.scope_id=b.scope_id JOIN bindings u ON u.scope_id=c.anc AND u.local_name=b.target_qname
    WHERE b.target_symbol IS NULL AND b.kind NOT IN('import','use') AND u.kind IN('import','use') AND u.target_symbol IS NOT NULL
    GROUP BY b.rowid
  `,
  );

  // PHP reads a type nothing imported as one of the file's own namespace.
  applyBindingPass(
    raw,
    `
    SELECT b.rowid AS rid, COALESCE(MIN(CASE WHEN s.file_id = bsc.file_id THEN s.id END), MIN(s.id)) AS sym
      FROM bindings b
      JOIN scopes bsc ON bsc.id = b.scope_id
      JOIN _filens n  ON n.file_id = bsc.file_id AND n.prefix != ''
      JOIN _sym s     ON s.qname = n.prefix || b.target_qname AND s.klass = 'type' AND s.lang = 'php'
     WHERE b.target_symbol IS NULL AND b.kind NOT IN ('import', 'use')
       AND b.scope_id IN (SELECT scope_id FROM _sc)
       AND NOT EXISTS (SELECT 1 FROM _sc c JOIN bindings u ON u.scope_id = c.anc AND u.local_name = b.target_qname
                        WHERE c.scope_id = b.scope_id AND u.kind = 'use')
     GROUP BY b.rowid
  `,
  );
}

/** The written name across the repository: qualified, through a `use`, then unique. */
function resolveByWrittenName(raw: Raw): void {
  raw.exec(`
    UPDATE bindings SET target_symbol = (
      SELECT s.id FROM symbols s
        JOIN scopes bsc ON bsc.id = bindings.scope_id
        JOIN files bf   ON bf.id = bsc.file_id
        JOIN _filegrp bg ON bg.file_id=bf.id
        JOIN _filegrp sg ON sg.file_id=s.file_id
       WHERE s.qname = bindings.target_qname AND s.lang = bf.lang
         AND (s.file_id=bf.id OR (bg.is_module=0 AND sg.is_module=0))
       -- What $this or a typed variable holds is a class, never a function of
       -- that name, and a class shipped twice is the copy in this file.
       ORDER BY (bindings.kind NOT IN ('import','use') AND s.kind = 'function'), (s.file_id != bf.id), s.id LIMIT 1
    )
    WHERE target_symbol IS NULL AND target_qname IS NOT NULL
      AND scope_id IN (SELECT scope_id FROM _sc)
      AND ${IN_REPO_BINDING.replaceAll('b.', 'bindings.')}
      AND ${NAME_FALLBACK_ALLOWED.replaceAll('b.', 'bindings.')}
  `);

  // A bare type name resolved through a `use` binding in an enclosing scope.
  applyBindingPass(
    raw,
    `
    SELECT b.rowid AS rid, s.id AS sym, MIN(c.depth) AS d
      FROM bindings b
      JOIN _sc c      ON c.scope_id = b.scope_id
      JOIN bindings u ON u.scope_id = c.anc AND u.local_name = b.target_qname
      JOIN scopes bsc ON bsc.id = b.scope_id
      JOIN files bf   ON bf.id = bsc.file_id
      JOIN _sym s     ON s.qname = u.target_qname AND s.lang = bf.lang
     WHERE b.target_symbol IS NULL AND b.target_qname IS NOT NULL
       AND b.scope_id IN (SELECT scope_id FROM _sc)
       AND ${IN_REPO_BINDING} AND ${NAME_FALLBACK_ALLOWED}
     GROUP BY b.rowid
  `,
  );

  // Last resort: a globally unique type of that name. A `use` states the whole
  // name, so it has no shorter one to match.
  applyBindingPass(
    raw,
    `
    SELECT b.rowid AS rid, MIN(s.id) AS sym
      FROM bindings b
      JOIN scopes bsc ON bsc.id = b.scope_id
      JOIN files bf   ON bf.id = bsc.file_id
      JOIN _sym s ON s.name = b.target_qname AND s.klass = 'type' AND s.lang = bf.lang
      JOIN _filegrp bg ON bg.file_id=bf.id
     WHERE b.target_symbol IS NULL AND b.target_qname IS NOT NULL
       AND b.scope_id IN (SELECT scope_id FROM _sc)
       AND ${IN_REPO_BINDING} AND ${NAME_FALLBACK_ALLOWED}
       AND b.kind != 'use'
       AND (s.file_id=bf.id OR (bg.is_module=0 AND s.is_module=0))
     GROUP BY b.rowid HAVING count(DISTINCT s.id) = 1
  `,
  );
}

function resolveBindingRound(raw: Raw): void {
  resolveImportedNames(raw);
  resolveTypesInScope(raw);
  resolveByWrittenName(raw);
}

/**
 * Bindings the packs recorded, plus this run's inferences. A type written down
 * at the site beats an inferred one, and a typed row beats an untyped one.
 */
function collectBindings(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _bind`);
  raw.exec(`
    CREATE TEMP TABLE _bind AS
    -- An imported "export const store = new Store()" is a Store here too.
    SELECT b.scope_id, b.local_name, COALESCE(i.target_qname, b.target_qname) AS target_qname,
           COALESCE(i.target_symbol, b.target_symbol) AS target_symbol, 0 AS inferred, b.kind
      FROM bindings b
      LEFT JOIN symbols v  ON v.id = b.target_symbol AND v.kind = 'variable' AND b.kind = 'import'
      LEFT JOIN bindings i ON i.scope_id = v.scope_id AND i.local_name = v.name
                          AND i.kind = 'assign' AND i.target_symbol IS NOT NULL
     UNION ALL
    SELECT b.scope_id, b.local_name, g.type, g.sym, 0, 'global'
      FROM bindings b
      JOIN scopes bs   ON bs.id = b.scope_id
      JOIN _filegrp fg ON fg.file_id = bs.file_id
      JOIN _globaltype g ON g.name = b.local_name AND g.grp = fg.grp
                        AND g.home IS (CASE WHEN fg.is_module = 1 THEN fg.file_id END)
     WHERE b.kind = 'global' AND b.target_qname IS NULL AND g.type IS NOT NULL
     UNION ALL
    SELECT scope_id, local_name, target_qname, target_symbol, 1 AS inferred, 'inferred' FROM _inferred
  `);
  raw.exec(`CREATE INDEX _bind_key ON _bind(scope_id, local_name)`);
}

/**
 * The binding each member reference's receiver actually refers to.
 *
 * *Nearest* binding, and only that one. The passes below used to join the whole
 * scope chain and take `MIN(depth)` over the rows that matched, which is not the
 * same thing: a scope that does not declare the member produces no row, so the
 * search walked straight past the nearest `$this` to an outer one. Inside
 * `new class extends Base { ... }` written in a method of `Host`, `$this->tag()`
 * found `Host::tag` -- the anonymous class binds `$this` two scopes closer, and
 * does not have `tag`. Shadowing is the normal case in every language here, so
 * the nearest binding is the only one that can be right.
 *
 * One row per (scope, name) is the storage contract, and a name bound twice in
 * one scope is reconciled on the way in: two different stated types collapse to
 * no type rather than to whichever was written first. See the binding insert in
 * the indexer's writer.
 */
export function buildReceivers(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _recv`);
  collectBindings(raw);
  raw.exec(`
    CREATE TEMP TABLE _recv AS
    WITH nearest AS (
      SELECT c.ref_id AS ref_id, MIN(c.depth) AS depth
        FROM _receiver_chain c
        JOIN _bind b ON b.scope_id = c.scope_id
                    AND b.local_name IN (c.receiver, c.container)
       GROUP BY c.ref_id
    )
    SELECT ref_id, target_symbol, target_qname, kind, name, own_kind FROM (
      SELECT n.ref_id AS ref_id, b.target_symbol AS target_symbol, b.target_qname AS target_qname,
             b.kind AS kind, b.local_name AS name,
             -- Only the receiver itself, never the container it was read from.
             CASE WHEN b.local_name = c.receiver THEN b.kind END AS own_kind,
             ROW_NUMBER() OVER (
               PARTITION BY n.ref_id
               ORDER BY (b.local_name != c.receiver), (b.target_qname IS NULL), b.inferred
             ) AS rn
        FROM nearest n
        JOIN _receiver_chain c ON c.ref_id = n.ref_id AND c.depth = n.depth
        JOIN _bind b  ON b.scope_id = c.scope_id
                     AND b.local_name IN (c.receiver, c.container)
    ) WHERE rn = 1
  `);
  raw.exec(`CREATE UNIQUE INDEX _recv_ref ON _recv(ref_id)`);
  // A receiver the pack says reads a global by name, without declaring it:
  // PHP's `$GLOBALS['db']`. The same thing as the global declaration, so the
  // same type, or the same untyped-global row when nothing states one.
  raw.exec(`
    INSERT OR IGNORE INTO _recv (ref_id, target_symbol, target_qname, kind, name)
    SELECT r.id, g.sym, g.type, 'global', json_extract(r.meta, '$.globalReceiver')
      FROM refs r
      JOIN _target_files t ON t.file_id = r.file_id
      JOIN _filegrp fg     ON fg.file_id = r.file_id
      LEFT JOIN _globaltype g ON g.name = json_extract(r.meta, '$.globalReceiver')
                             AND g.grp = fg.grp
                             AND g.home IS (CASE WHEN fg.is_module = 1 THEN fg.file_id END)
     WHERE json_extract(r.meta, '$.globalReceiver') IS NOT NULL
  `);
}
