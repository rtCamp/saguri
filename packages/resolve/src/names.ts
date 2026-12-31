import { type Raw, applyPass, NOT_GLOBAL, nameable, KIND_FITS, NO_KNOWN_VALUE, count } from './sql.ts';
import { IN_REPO_BINDING, NAME_FALLBACK_ALLOWED } from './bindings.ts';
import { buildPlatformNames } from './platform.ts';

/** An ambiguous name records at most this many candidates. */
const MAX_AMBIGUOUS_CANDIDATES = 8;

/** A literal assigned to a stable dotted object path, used across files. */
export function resolveNamespaceObjects(raw: Raw): void {
  applyPass(
    raw,
    `
    SELECT r.id AS ref_id, MIN(s.id) AS sym
      FROM refs r
      JOIN _target_files tf ON tf.file_id = r.file_id
      JOIN _filegrp fg ON fg.file_id = r.file_id
      JOIN _sym s ON s.grp = fg.grp AND s.name = r.name
                 AND json_extract(s.meta, '$.namespaceObject') = r.receiver
     WHERE r.resolved_symbol IS NULL AND r.receiver IS NOT NULL
       AND json_extract(r.meta, '$.external') IS NULL
       AND json_extract(r.meta, '$.runtime') IS NULL
       -- An object a test sets up is not the one the code under test is given.
       AND NOT EXISTS (SELECT 1 FROM files t, files f WHERE t.id = s.file_id AND f.id = r.file_id
                          AND t.provenance = 'test' AND f.provenance <> 'test')
     GROUP BY r.id
    HAVING count(DISTINCT s.id) = 1
  `,
    0.91,
  );
}

export function resolveQualified(raw: Raw): void {
  applyPass(
    raw,
    `
    SELECT r.id AS ref_id, COALESCE(MIN(CASE WHEN s.file_id = r.file_id THEN s.id END), MIN(s.id)) AS sym
      FROM refs r
      JOIN _target_files t ON r.file_id = t.file_id
      JOIN _filegrp fg ON fg.file_id = r.file_id
      JOIN _sym s ON s.qname = json_extract(r.meta, '$.qualified') AND s.grp = fg.grp AND ${KIND_FITS}
     WHERE r.resolved_symbol IS NULL AND json_extract(r.meta, '$.qualified') IS NOT NULL
     GROUP BY r.id
  `,
    1.0,
  );
  // PHP's `Foo::class` spells out the whole name: a class called Foo elsewhere is never it.
  raw.exec(`
    UPDATE refs SET meta = json_set(meta, '$.external', json_extract(meta, '$.qualified'))
     WHERE role = 'read' AND receiver IS NULL AND resolved_symbol IS NULL
       AND file_id IN (SELECT file_id FROM _target_files) AND json_extract(meta, '$.qualified') IS NOT NULL
  `);
}

/**
 * A binding in the enclosing scope chain: `use Foo\Bar;` makes the bare name
 * `Bar` mean `Foo\Bar` here and nowhere else. Without this step `use`
 * statements would never resolve.
 */
export function resolveViaBindings(raw: Raw): void {
  // The binding's own target first. It was resolved against the file the import
  // names, and re-deriving it from the qname here throws that away: with two
  // packages exporting `cn`, the binding knew which file and this rung answered
  // with the other one -- at 0.95, in a monorepo, 226 times.
  applyPass(
    raw,
    `
    SELECT c.ref_id AS ref_id, b.target_symbol AS sym, MIN(c.depth) AS d
      FROM _chain c
      JOIN refs r     ON r.id = c.ref_id AND r.resolved_symbol IS NULL AND r.receiver IS NULL
      JOIN bindings b ON b.scope_id = c.scope_id AND b.local_name = r.name
     WHERE b.target_symbol IS NOT NULL AND ${NOT_GLOBAL}
     GROUP BY c.ref_id
  `,
    0.95,
  );

  // A binding that never resolved to a symbol still names a target: PHP's
  // `use App\Models\User` carries the qualified name whether or not this index
  // holds the class.
  applyPass(
    raw,
    `
    SELECT c.ref_id AS ref_id, s.id AS sym, MIN(c.depth) AS d
      FROM _chain c
      JOIN refs r     ON r.id = c.ref_id AND r.resolved_symbol IS NULL AND r.receiver IS NULL
      JOIN bindings b ON b.scope_id = c.scope_id AND b.local_name = r.name
      JOIN _filegrp fg ON fg.file_id = r.file_id
      JOIN _sym s     ON s.qname = b.target_qname AND s.grp = fg.grp
     WHERE ${IN_REPO_BINDING} AND ${NAME_FALLBACK_ALLOWED} AND ${NOT_GLOBAL}
     GROUP BY c.ref_id
  `,
    0.95,
  );
}

/**
 * A declaration in the reference's own scope chain.
 *
 * `widgetModel = new ModelConstructor( modelAttributes )` in widgets/media.js
 * names a `var` declared 44 lines above it, in the same function body. Nothing
 * bound it -- it is a declaration, not an import -- so the ladder fell through
 * to the file-wide rungs, where three functions in that file declare a
 * `ModelConstructor` and the answer became a candidate list.
 *
 * Lexical scope is the whole point of the scope tables, and this is the rung
 * that uses them for declarations rather than for bindings: nearest enclosing
 * scope wins, and a name declared in an inner scope shadows the same name
 * outside it exactly as the language says.
 *
 * Only for references with no receiver: a member call is about the receiver's
 * type, not about what happens to be in scope.
 */
export function resolveInScope(raw: Raw): void {
  applyPass(
    raw,
    `
    SELECT ref_id, sym FROM (
      SELECT c.ref_id AS ref_id, MIN(s.id) AS sym, MIN(c.depth) AS depth,
             count(DISTINCT s.id) AS n
        FROM _chain c
        JOIN refs r ON r.id = c.ref_id AND r.resolved_symbol IS NULL AND r.receiver IS NULL
        JOIN _sym s ON s.scope_id = c.scope_id AND s.name = r.name
       WHERE json_extract(r.meta, '$.external') IS NULL AND ${NOT_GLOBAL}
         AND NOT (s.klass = 'method' AND r.role = 'call')
         AND ${KIND_FITS}
         AND NOT EXISTS (SELECT 1 FROM _chain n JOIN bindings p ON p.scope_id = n.scope_id AND p.local_name = r.name AND ${NO_KNOWN_VALUE}
                          WHERE n.ref_id = c.ref_id AND n.depth < c.depth)
       GROUP BY c.ref_id, c.depth
    ) WHERE n = 1
    GROUP BY ref_id HAVING depth = MIN(depth)
  `,
    0.92,
  );
}

/**
 * `const { getUser } = usersStore()`: the `getUser` of the file that declares
 * `usersStore`, when that file has exactly one.
 */
export function resolveReturnedNames(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _returned`);
  raw.exec(
    `CREATE TEMP TABLE _returned (scope_id INTEGER NOT NULL, local TEXT NOT NULL, file_id INTEGER NOT NULL, name TEXT NOT NULL, PRIMARY KEY (scope_id, local))`,
  );
  const made = raw
    .prepare(
      `
    SELECT r.scope_id AS scope, k.file_id AS file, json_extract(r.meta, '$.assigns') AS pattern
      FROM refs r
      JOIN _target_files t ON t.file_id = r.file_id
      JOIN symbols k ON k.id = r.resolved_symbol
     WHERE r.role = 'call' AND r.confidence >= 0.5 AND r.meta LIKE '%"assigns":"{%'
  `,
    )
    .all() as { scope: number; file: number; pattern: string }[];
  const insert = raw.prepare(`INSERT OR IGNORE INTO _returned VALUES (?, ?, ?, ?)`);
  for (const { scope, file, pattern } of made) {
    for (const part of pattern.slice(1, -1).split(',')) {
      const [, name, local] = /^\s*([\w$]+)\s*(?::\s*([\w$]+)\s*)?(?:=|$)/.exec(part) ?? [];
      if (name) insert.run(scope, local ?? name, file, name);
    }
  }
  applyPass(
    raw,
    `
    SELECT ref_id, sym FROM (
      SELECT c.ref_id AS ref_id, MIN(s.id) AS sym, c.depth AS depth, count(DISTINCT s.id) AS n
        FROM _returned t
        JOIN _chain c ON c.scope_id = t.scope_id
        JOIN refs r   ON r.id = c.ref_id AND r.name = t.local AND r.role = 'call' AND r.receiver IS NULL AND r.resolved_symbol IS NULL
        JOIN _sym s   ON s.file_id = t.file_id AND s.name = t.name AND s.klass != 'type'
                       AND (s.klass != 'member' OR s.id IN (SELECT id FROM symbols WHERE kind = 'variable'))
       WHERE NOT EXISTS (SELECT 1 FROM _chain n JOIN bindings p ON p.scope_id = n.scope_id AND p.local_name = r.name
                          WHERE n.ref_id = c.ref_id AND n.depth < c.depth)
       GROUP BY c.ref_id, c.depth
    ) WHERE n = 1
    GROUP BY ref_id HAVING depth = MIN(depth)
  `,
    0.8,
  );
}

/** What each still-unresolved reference is looking for. */
function buildWorklist(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _want`);
  raw.exec(`
    CREATE TEMP TABLE _want AS
    SELECT r.id AS ref_id, r.file_id AS file_id, r.name AS name, fg.grp AS grp,fg.is_module AS is_module,
           CASE WHEN r.role = 'call' THEN json_extract(r.meta, '$.argc') END AS argc,
           CASE
             WHEN r.role IN ('new','extends','implements','return-type') THEN 'type'
             WHEN r.receiver IS NOT NULL THEN 'method'
             ELSE 'function'
           END AS klass,
           -- PHP's Name::method() says whose method it is.
           CASE WHEN fg.grp = 'php' AND r.receiver NOT GLOB '*[^A-Za-z0-9_\\]*'
             THEN '\\' || ltrim(r.receiver, '\\') || '::' || r.name END AS member,
           r.receiver IS 'this' AND fg.grp <> 'php' AS on_this,
           -- $this->cache->get() or app()->get() is another object's get(), so not
           -- the one of the class it is written in, unless the receiver names it. With
           -- that one ruled out, the only other of the name is still a guess.
           CASE WHEN r.receiver GLOB '*[[.(>]*' AND NOT (r.receiver LIKE '%self::%' OR r.receiver LIKE '%static::%'
                     OR r.receiver LIKE '%new self%' OR r.receiver LIKE '%new static%') THEN (
             SELECT sc.id FROM _chain c JOIN scopes sc ON sc.id = c.scope_id AND sc.kind = 'class'
               JOIN symbols k ON k.id = sc.symbol_id
              WHERE c.ref_id = r.id AND instr(r.receiver, k.name) = 0
              ORDER BY c.depth LIMIT 1) END AS not_scope,
           -- callback() calls what the caller passed in, not a function of that name.
           CASE WHEN r.receiver IS NULL THEN (
             SELECT p.kind FROM _chain c JOIN bindings p ON p.scope_id = c.scope_id AND p.local_name = r.name AND ${NO_KNOWN_VALUE}
              WHERE c.ref_id = r.id ORDER BY c.depth LIMIT 1) END AS passed_in
      FROM refs r
      JOIN _filegrp fg ON fg.file_id = r.file_id
      JOIN _target_files t ON r.file_id = t.file_id
     WHERE r.resolved_symbol IS NULL
       -- Known to come from a dependency, or to be a call on the runtime:
       -- neither the name passes nor the ambiguous rung should offer a
       -- same-named local symbol for it.
       AND json_extract(r.meta, '$.external') IS NULL
       AND json_extract(r.meta, '$.runtime') IS NULL
       AND ${NOT_GLOBAL}
  `);
  raw.exec(`DELETE FROM _want WHERE passed_in = 'param' AND klass <> 'type'`);
  raw.exec(`CREATE UNIQUE INDEX _want_ref ON _want(ref_id)`);
  raw.exec(`CREATE INDEX _want_name ON _want(name, klass)`);
  raw.exec(`CREATE INDEX _want_file ON _want(file_id, name)`);
}

/**
 * How many arguments each declaration accepts, from what the packs measured.
 *
 * Kept as a table rather than read out of symbol meta in the join: SQLite
 * re-parses the JSON per candidate row otherwise, which on WordPress core is
 * millions of parses for a tie-breaker.
 */
function buildArity(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _arity`);
  raw.exec(`
    CREATE TEMP TABLE _arity AS
    SELECT id AS sym,
           json_extract(meta, '$.arity.min') AS mn,
           json_extract(meta, '$.arity.max') AS mx
      FROM symbols
     WHERE json_extract(meta, '$.arity') IS NOT NULL
  `);
  raw.exec(`CREATE UNIQUE INDEX _arity_sym ON _arity(sym)`);
}

/**
 * Candidates the call site cannot be calling, by argument count.
 *
 * `wp-admin/includes/noop.php` declares `__()`, `_x()`, `esc_attr()`,
 * `add_filter()`, `apply_filters()`, `get_option()` and `get_bloginfo()` as
 * empty no-argument stubs, for the requests that load none of WordPress. Every
 * one of them makes the real function -- the most-called functions in the
 * project -- an ambiguous name, and the ladder was choosing between the two by
 * symbol id. `__( 'Save' )` passes one argument, and the stub takes none.
 *
 * Written as a filter that can only *break a tie*: each rung is tried first
 * without it, exactly as before, and only a rung that came back ambiguous is
 * retried with the incompatible candidates removed. So this can turn no answer
 * into an answer, and can never change an answer the resolver already had --
 * which matters because code does sometimes call a function with the wrong
 * number of arguments, and being wrong about that should cost nothing.
 *
 * A candidate whose arity nobody measured is compatible with everything.
 */
const ARITY_OK = `
  w.argc IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM _arity a
     WHERE a.sym = s.id
       AND (w.argc < a.mn OR (a.mx IS NOT NULL AND w.argc > a.mx))
  )`;

/**
 * A member of no named type is reachable in its own file, and nowhere else.
 *
 * The Backbone-era half of WordPress is object literals handed to
 * `Backbone.View.extend()`, and their members are real declarations that
 * `this.toggleNav()` two lines below must reach. But they have no type to key
 * on, so *globally* they are noise: some literal in nav-menu.js declares
 * `find:`, and `$( x ).find( '.item' )` in another file was reaching it at 0.60
 * on the strength of being the only `find` in the repository. That is exactly
 * the false-edge risk the plan predicted for jQuery and Backbone names.
 *
 * Proximity is the only evidence such a declaration carries, so it is the only
 * evidence used. The same-file rungs already restrict by file; this restricts
 * the global ones and the candidate list.
 *
 * JavaScript's this.render() is a method of the object around it. One its class or
 * a parent has is found by then, so another file's render() is not it.
 *
 * ({ onClose }) => onClose() reaches at most the property its own file declares,
 * const { save } = useForm() no other save() of that file, and new Adapter() on a
 * parameter only the Adapter of a file that wires its own modules.
 */
const IN_REACH = `(s.file_id = w.file_id OR s.filelocal = 0 AND w.on_this = 0) AND ${nameable('w.file_id')}
  AND (w.passed_in IS NULL OR (w.passed_in = 'alias' AND s.file_id <> w.file_id)
    OR (s.file_id = w.file_id AND (w.klass = 'type' OR w.passed_in IN ('prop','alias') AND s.klass = 'member'
      AND s.id NOT IN (SELECT id FROM symbols WHERE kind = 'variable'))))`;

/**
 * The one kind crossing the "any kind" rungs must never make.
 *
 * Those rungs exist for the crossings that are real: a `->` call reaching a
 * property that holds a closure, a `new` reaching a class or an interface. A
 * call with a receiver reaching a plain *function*, or a bare call reaching a
 * *method*, is not loose matching -- it is impossible in PHP, JavaScript and
 * Python alike. `$wp_query->is_robots()` took the same-file rung to the
 * `is_robots` function declared eight lines above it, at 0.70, instead of
 * WP_Query::is_robots. `count($data)` inside SplFixedArray took it to
 * SplFixedArray::count, turning a builtin into a false edge. Nor is the
 * variable in `const match = text.match(...)` what the call reaches.
 */
const POSSIBLE_KIND = `
  -- On an unknown object, a method spelled the same way is the better match.
  NOT (s.respelled = 1 AND s.klass = 'method') AND
  NOT (w.klass = 'method'   AND s.klass = 'function')
  AND NOT (w.klass = 'function' AND s.klass = 'method')
  AND NOT (s.lang = 'php' AND w.klass <> s.klass)
  AND NOT (w.klass = 'method'   AND s.id IN (SELECT id FROM symbols WHERE kind = 'variable'))
  AND (w.member IS NULL OR lower(substr('\\' || s.qname, -length(w.member))) = lower(w.member))
  AND ${IN_REACH}`;

/** Where a bare name may be found, nearest first. */
const NAME_RUNGS = [
  { label: 'same file', confidence: 0.8, where: `s.file_id = w.file_id AND s.klass = w.klass` },
  { label: 'same file (any kind)', confidence: 0.7, where: `s.file_id = w.file_id` },
  {
    label: 'global unique',
    confidence: 0.6,
    where: `s.klass = w.klass AND s.is_module=0 AND w.is_module=0`,
  },
  { label: 'global unique (any kind)', confidence: 0.45, where: `1 = 1` },
] as const;

export function resolveByName(raw: Raw, progress: (phase: string) => void): void {
  buildWorklist(raw);
  buildArity(raw);

  for (const pass of NAME_RUNGS) {
    progress(pass.label);
    applyPass(
      raw,
      `
      SELECT w.ref_id AS ref_id, MIN(s.id) AS sym
        FROM _want w
        JOIN _sym s ON s.name = w.name AND s.grp = w.grp AND (${pass.where})
       WHERE ${POSSIBLE_KIND}
       GROUP BY w.ref_id
      HAVING count(DISTINCT s.id) = 1 AND NOT max(s.scope_id IS w.not_scope)
    `,
      pass.confidence,
    );

    // Same rung, same confidence, for the refs it left ambiguous: the call
    // site's argument count as a tie-breaker.
    applyPass(
      raw,
      `
      SELECT w.ref_id AS ref_id, MIN(s.id) AS sym
        FROM _want w
        JOIN refs r ON r.id = w.ref_id AND r.resolved_symbol IS NULL
        JOIN _sym s ON s.name = w.name AND s.grp = w.grp AND (${pass.where})
       WHERE ${POSSIBLE_KIND} AND ${ARITY_OK}
       GROUP BY w.ref_id
      HAVING count(DISTINCT s.id) = 1 AND NOT max(s.scope_id IS w.not_scope)
    `,
      pass.confidence,
    );

    // Shrink the worklist, so later passes do not rescan what already resolved.
    raw.exec(`
      DELETE FROM _want WHERE EXISTS (
        SELECT 1 FROM refs r WHERE r.id = _want.ref_id AND r.resolved_symbol IS NOT NULL
      )
    `);
  }
}

/**
 * A name the language defines is not resolved by guessing between several
 * local declarations. `substr($s, 0, 3)` is PHP's substr, and the candidate
 * rung was answering it with `ParagonIE_Sodium_Core_Util::substr` -- 2,340
 * times on WordPress core, the single largest group in this tier, alongside
 * `count`, `strlen`, `file_exists`, `header`, `parse_url` and `fread`. Only
 * the candidate rung is refused: a bare call is still resolved confidently to
 * a repository declaration when there is exactly one, which is what a real
 * polyfill of a builtin looks like.
 */
function dropLanguageNames(raw: Raw, builtins: ReadonlyMap<string, ReadonlySet<string>> | undefined): void {
  raw.exec(`DROP TABLE IF EXISTS _builtin`);
  raw.exec(`CREATE TEMP TABLE _builtin (lang TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (lang, name))`);
  if (builtins) {
    const insert = raw.prepare(`INSERT OR IGNORE INTO _builtin (lang, name) VALUES (?, ?)`);
    for (const [lang, names] of builtins) for (const name of names) insert.run(lang, name);
  }
  // The same holds for the platform a plugin runs on: `\get_option()` is the
  // platform's function, not a guess between local methods of that name.
  // Matched on what the name means, so an imported alias of a platform function is refused too.
  raw.exec(`INSERT OR IGNORE INTO _builtin (lang, name) SELECT lang, name FROM _platform`);
  buildPlatformNames(raw);
  raw.exec(`
    DELETE FROM _want WHERE ref_id IN (
      SELECT w.ref_id FROM _want w
        JOIN refs r  ON r.id = w.ref_id AND r.receiver IS NULL
        JOIN files f ON f.id = r.file_id
        JOIN _builtin b ON b.lang = f.lang AND b.name = r.name
      UNION
      SELECT w.ref_id FROM _want w
        JOIN refs r  ON r.id = w.ref_id AND r.receiver IS NULL
        JOIN files f ON f.id = r.file_id
        JOIN _platform_name n ON n.ref_id = r.id AND n.target IS NOT NULL
        JOIN _platform p ON p.lang = f.lang AND p.name = n.target
    )
  `);
}

/**
 * Ambiguous names.
 *
 * Rather than dropping these and resolving only names that are globally unique,
 * the best candidate of the right kind is recorded at low confidence and
 * the full candidate list kept in meta, so the information survives without
 * inflating the graph with one edge per candidate, which would cost an agent
 * far more tokens than the extra recall is worth.
 */
export function recordAmbiguous(
  raw: Raw,
  builtins: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): number {
  dropLanguageNames(raw, builtins);
  // The worklist was built before the last inference round, which resolved some
  // of it. Recording a candidate list over a real answer would be a regression
  // wearing a candidate list's clothes.
  raw.exec(`
    DELETE FROM _want WHERE EXISTS (
      SELECT 1 FROM refs r WHERE r.id = _want.ref_id AND r.resolved_symbol IS NOT NULL
    )
  `);

  raw.exec(`DROP TABLE IF EXISTS _cand`);
  raw.exec(`
    CREATE TEMP TABLE _cand AS
    SELECT w.ref_id AS ref_id, s.id AS sym,
           ROW_NUMBER() OVER (
             PARTITION BY w.ref_id
             ORDER BY (s.klass = w.klass) DESC, (${ARITY_OK}) DESC, s.id
           ) AS rn,
           COUNT(*)     OVER (PARTITION BY w.ref_id) AS total
      FROM _want w
      JOIN _sym s ON s.name = w.name AND s.grp = w.grp
     WHERE ${IN_REACH}
  `);
  raw.exec(`DELETE FROM _cand WHERE rn > ${MAX_AMBIGUOUS_CANDIDATES}`);

  raw.exec(`DROP TABLE IF EXISTS _ambiguous`);
  raw.exec(`
    CREATE TEMP TABLE _ambiguous AS
    SELECT ref_id, MAX(total) AS total,
           json_group_array(sym) AS candidates,
           MIN(CASE WHEN rn = 1 THEN sym END) AS sym
      FROM (SELECT * FROM _cand ORDER BY ref_id, rn)
     GROUP BY ref_id
  `);
  raw.exec(`CREATE UNIQUE INDEX _amb_ref ON _ambiguous(ref_id)`);

  raw.exec(`
    UPDATE refs SET
      resolved_symbol = (SELECT sym FROM _ambiguous a WHERE a.ref_id = refs.id),
      confidence = 0.25,
      meta = json_set(
               json_set(
                 json_set(meta, '$.ambiguous', (SELECT total FROM _ambiguous a WHERE a.ref_id = refs.id)),
                 '$.candidates', json((SELECT candidates FROM _ambiguous a WHERE a.ref_id = refs.id))),
               '$.candidateKind', CASE WHEN receiver IS NULL
                 THEN 'duplicate-declaration' ELSE 'untyped-receiver' END)
    WHERE id IN (SELECT ref_id FROM _ambiguous)
  `);

  return count(raw, `SELECT count(*) c FROM _ambiguous`);
}
