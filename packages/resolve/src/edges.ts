import { type Raw } from './sql.ts';

/**
 * An override a call on the current object may land in.
 *
 * Below every rung that names its target (0.80 and up): the call is written
 * against the base, and which override runs depends on the object. At or above
 * the 0.5 floor every consumer applies by default, and high enough that a trace,
 * which multiplies confidence along a path, follows it a few calls deeper rather
 * than stopping at the override itself.
 */
export const OVERRIDE_DISPATCH_CONFIDENCE = 0.7;

const ROLE_TO_EDGE: Record<string, string> = {
  call: 'calls',
  new: 'constructs',
  extends: 'extends',
  implements: 'implements',
  'return-type': 'returns',
  read: 'reads',
  write: 'writes',
};

/**
 * The edge types resolution itself creates.
 *
 * The report counts these rather than everything that is not `contains`,
 * because a framework pass writes edges too and its edges from the *previous*
 * index are still in the table while this one runs. Counting them made a warm
 * re-index of frappe report 47,938 edges where a cold one reported 47,005 --
 * the same graph both times, and the larger number an artefact of what had not
 * been cleared yet.
 */
export const RESOLVER_EDGE_TYPES = [...new Set(Object.values(ROLE_TO_EDGE))];

/**
 * Collapse resolved references into edges.
 *
 * Repeat calls become one row carrying every call site, so "who calls X" is
 * answerable with exact coordinates and without opening a file -- the single
 * biggest token saving available to an agent.
 */
export function buildEdges(raw: Raw): void {
  const cases = Object.entries(ROLE_TO_EDGE)
    .map(([role, edge]) => `WHEN '${role}' THEN '${edge}'`)
    .join(' ');

  raw.exec(`
    INSERT INTO edges (src, dst, type, confidence, weight, meta)
    SELECT o.symbol_id AS src,
           r.resolved_symbol AS dst,
           CASE r.role ${cases} ELSE 'calls' END AS type,
           MAX(r.confidence) AS confidence,
           COUNT(*) AS weight,
           json_object('call_sites', json_group_array(
             json_object('path', f.path, 'line', r.line, 'col', r.col, 'off', r.off)
           )) AS meta
      FROM refs r
      JOIN _target_files t ON r.file_id = t.file_id
      JOIN files f        ON f.id = r.file_id
      JOIN _scope_owner o ON o.scope_id = r.scope_id
     WHERE r.resolved_symbol IS NOT NULL AND o.symbol_id != r.resolved_symbol
       -- A class listed in a constant is not constructed by the class listing
       -- it; buildLateBoundListEdges hands it to the loop that does.
       AND json_extract(r.meta, '$.listedIn') IS NULL
     GROUP BY o.symbol_id, r.resolved_symbol, type
    ON CONFLICT(src, dst, type) DO UPDATE SET
      weight = weight + excluded.weight,
      confidence = MAX(confidence, excluded.confidence)
  `);
}

/** The constructor each constructed class runs, into `_init`. */
function findInitializers(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _built`);
  raw.exec(`
    CREATE TEMP TABLE _built AS
    SELECT DISTINCT r.resolved_symbol AS type_id
      FROM refs r
      JOIN _target_files t ON r.file_id = t.file_id
      JOIN _sym k ON k.id = r.resolved_symbol AND k.klass = 'type'
     WHERE r.role IN ('new', 'call')
     UNION
    -- A subclass's listed classes, which a target file's static:: loop may
    -- construct though the subclass is not being relinked.
    SELECT r.resolved_symbol
      FROM refs r
      JOIN _sym k ON k.id = r.resolved_symbol AND k.klass = 'type'
     WHERE r.role = 'new' AND json_extract(r.meta, '$.listedIn') IS NOT NULL
  `);
  raw.exec(`DROP TABLE IF EXISTS _init_cand`);
  raw.exec(`
    CREATE TEMP TABLE _init_cand AS
    SELECT c.child AS type_id, c.ancestor AS owner, m.id AS init, c.depth AS depth,
           k.kind = 'trait' AS trait
      FROM (
        SELECT type_id AS child, type_id AS ancestor, 0 AS depth FROM _built
         UNION ALL
        SELECT a.child, a.ancestor, a.depth
          FROM _ancestors a JOIN _built b ON b.type_id = a.child
      ) c
      JOIN symbols k ON k.id = c.ancestor AND k.kind != 'interface'
      JOIN scopes sc ON sc.symbol_id = c.ancestor
      JOIN _sym m    ON m.scope_id = sc.id AND m.klass IN ('method', 'function') AND m.respelled = 0
                    AND json_extract(m.meta, '$.initializer') = 1
  `);
  // The nearest one, but only when every other candidate is above it on its own
  // chain. With several bases (Python's `class Child(Left, Right)`), which
  // constructor runs is a matter of method-resolution order: Left's ancestor's
  // can beat Right's nearer one. Two branches each offering one is left alone.
  // A trait's members are the using class's own, so a trait's constructor beats
  // anything at its depth or deeper; an interface declares and never runs one.
  raw.exec(`DROP TABLE IF EXISTS _init`);
  raw.exec(`
    CREATE TEMP TABLE _init AS
    SELECT n.type_id, n.init FROM (
      SELECT type_id, owner, init, depth, trait,
             ROW_NUMBER() OVER (PARTITION BY type_id ORDER BY depth, trait DESC, init) AS rn
        FROM _init_cand
    ) n
     WHERE n.rn = 1
       AND NOT EXISTS (
         SELECT 1 FROM _init_cand o
          WHERE o.type_id = n.type_id AND o.owner != n.owner
            AND NOT (n.trait AND o.depth >= n.depth)
            AND NOT EXISTS (SELECT 1 FROM _ancestors a WHERE a.child = n.owner AND a.ancestor = o.owner)
       )
  `);
  raw.exec(`CREATE UNIQUE INDEX _init_type ON _init(type_id)`);
}

/**
 * Constructing a class runs its constructor.
 *
 * `new ExampleController()` produced a `constructs` edge to the class and
 * nothing else, so every trace stopped at the class node: the constructor it
 * runs -- often inherited, an abstract base's `__construct` that registers the
 * subclass -- was never reached. Each construction also gets a `calls` edge to
 * the constructor the class declares, or else the nearest one an ancestor
 * declares, at the construction's own confidence: running it is what
 * constructing means. The packs mark constructors as `initializer` in symbol
 * meta; a construction resolved to a class (`new X`, or calling the class
 * itself where the language constructs that way) is what reaches one. Only
 * hierarchy links resolved at 0.5 or above are followed, and an inherited
 * constructor offered by two branches of a multiple-inheritance hierarchy is
 * not chosen between.
 */
export function buildInitializerEdges(raw: Raw): void {
  findInitializers(raw);
  raw.exec(`
    INSERT INTO edges (src, dst, type, confidence, weight, meta)
    SELECT o.symbol_id AS src, i.init AS dst, 'calls', MAX(r.confidence), COUNT(*) AS weight,
           json_object('call_sites', json_group_array(
             json_object('path', f.path, 'line', r.line, 'col', r.col, 'off', r.off)
           )) AS meta
      FROM refs r
      JOIN _target_files t ON r.file_id = t.file_id
      JOIN files f         ON f.id = r.file_id
      JOIN _init i         ON i.type_id = r.resolved_symbol
      JOIN _scope_owner o  ON o.scope_id = r.scope_id
     WHERE r.role IN ('new', 'call') AND o.symbol_id != i.init
       AND json_extract(r.meta, '$.listedIn') IS NULL
     GROUP BY o.symbol_id, i.init
    ON CONFLICT(src, dst, type) DO UPDATE SET
      confidence = MAX(edges.confidence, excluded.confidence),
      weight = edges.weight + excluded.weight
  `);
}

/**
 * A call on the object's own runtime class, to the overrides it may land in.
 *
 * `$this->register_routes()` in an abstract controller's constructor is written
 * against the abstract declaration, and that is what it resolves to -- but that
 * body never runs. What runs is `register_routes` in whichever subclass the
 * object is, so "who calls ExampleController::register_routes" came back empty
 * and every trace through a base class stopped at a declaration. Each override
 * of the called name in a class descending from the receiver's class gets an
 * edge of its own, marked `dispatch: override` and kept below every rung that
 * names its target.
 *
 * Only down links the resolver is sure of, which is all `_ancestors` holds: a
 * parent the ambiguous rung picked among same-named classes would put a
 * confident edge on a guess.
 *
 * Only a receiver the pack bound as `this` -- a name for the runtime class:
 * `$this`, `static`, `this`, Python's `self`. `self::m()` and `parent::m()` name
 * a fixed class and are left alone. The reference keeps its own answer; when
 * the base never declares the method at all (an abstract base calling what only
 * its subclasses implement), these are the only edges the call gets that name
 * a real target.
 *
 * PHP's `$this->skin->after()`, on a property or parameter of a stated type, may
 * run a subclass's method as well. A family of a dozen or more says too little to
 * list, and an object made with `new` right there is exactly that class.
 *
 * A call bound to a private method of its own class is left alone: a subclass
 * method of the same name is a different method, and the call never reaches it
 * -- unless the pack marked the call `lateBound`, looked up by name on the
 * runtime class.
 *
 * A stronger edge between the same two symbols wins and is left as it is. A
 * weaker one -- a name-rung guess that happened to pick one of the overrides --
 * is raised to this tier and marked, since the hierarchy now vouches for it.
 */
export function buildOverrideEdges(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _family`);
  raw.exec(`
    CREATE TEMP TABLE _family AS
    WITH called AS MATERIALIZED (
      SELECT DISTINCT v.target_symbol AS type, r.name
        FROM _recv v
        JOIN refs r  ON r.id = v.ref_id AND r.role = 'call'
        JOIN files f ON f.id = r.file_id AND f.lang = 'php'
       WHERE v.kind IN ('param', 'field', 'inferred') AND v.target_symbol IS NOT NULL
    )
    SELECT c.type, c.name
      FROM called c
      JOIN _ancestors a ON a.ancestor = c.type
      JOIN scopes sc    ON sc.symbol_id = a.child
      JOIN _sym m       ON m.scope_id = sc.id AND m.name = c.name AND m.klass = 'method'
     GROUP BY c.type, c.name HAVING count(*) < 12
  `);
  raw.exec(`
    INSERT INTO edges (src, dst, type, confidence, weight, meta)
    SELECT o.symbol_id AS src, m.id AS dst, 'calls', ${OVERRIDE_DISPATCH_CONFIDENCE},
           COUNT(*) AS weight,
           json_object('dispatch', 'override', 'call_sites', json_group_array(
             json_object('path', f.path, 'line', r.line, 'col', r.col, 'off', r.off)
           )) AS meta
      FROM refs r
      JOIN _target_files t ON r.file_id = t.file_id
      JOIN files f         ON f.id = r.file_id
      JOIN _recv v         ON v.ref_id = r.id AND (v.own_kind = 'this'
                          OR v.kind IN ('param', 'field', 'inferred') AND (v.target_symbol, r.name) IN (SELECT type, name FROM _family))
      JOIN _ancestors a    ON a.ancestor = v.target_symbol
      JOIN scopes msc      ON msc.symbol_id = a.child
      JOIN _sym m          ON m.scope_id = msc.id AND m.name = r.name AND m.klass IN ('method', 'function')
      JOIN _scope_owner o  ON o.scope_id = r.scope_id
      LEFT JOIN symbols bound ON bound.id = r.resolved_symbol
      LEFT JOIN scopes bsc ON bsc.id = bound.scope_id
     WHERE r.role = 'call'
       AND o.symbol_id != m.id
       -- A private method of the class the call is written in is never
       -- overridden: the call stays where it is. An ancestor's private method
       -- is invisible from here, so the call is looked up on the object. And a
       -- late-bound call is looked up on the runtime class regardless (PHP's
       -- static::).
       AND NOT (json_extract(bound.meta, '$.visibility') IS 'private'
                AND bsc.symbol_id = v.target_symbol
                AND json_extract(r.meta, '$.lateBound') IS NOT 1)
     GROUP BY o.symbol_id, m.id
    ON CONFLICT(src, dst, type) DO UPDATE SET
      confidence = excluded.confidence,
      meta = json_set(edges.meta, '$.dispatch', 'override')
     WHERE edges.confidence < excluded.confidence
  `);
}

/**
 * `foreach ( static::MODULES as $c ) { new $c(); }`, into the lists subclasses
 * redeclare.
 *
 * The pack expands the loop from the list the class it is written in declares,
 * marking each construction `staticList` with the constant and `listClass` with
 * that class. Which list runs is the runtime class's: a descendant that
 * redeclares the constant replaces it. Its entries -- references in the
 * descendant's scope marked `listedIn` -- each get a `constructs` edge from the
 * loop, and a `calls` edge to the constructor that construction runs, at the
 * override-dispatch tier and marked so: written against the base, landing on
 * whichever subclass the object is. Hierarchy links as buildOverrideEdges.
 *
 * Each loop's file depends on the file declaring the redeclared list, so editing
 * that list relinks the loop.
 */
export function buildLateBoundListEdges(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _late_list`);
  raw.exec(`
    CREATE TEMP TABLE _late_list AS
    SELECT DISTINCT o.symbol_id AS src, l.resolved_symbol AS dst,
           MIN(l.confidence, ${OVERRIDE_DISPATCH_CONFIDENCE}) AS confidence,
           r.file_id AS file_id, l.file_id AS list_file,
           f.path AS path, r.line AS line, r.col AS col, r.off AS off
      FROM refs r
      JOIN _target_files t ON r.file_id = t.file_id
      JOIN files f         ON f.id = r.file_id
      JOIN _scope_owner o  ON o.scope_id = r.scope_id
      JOIN symbols base    ON base.file_id = r.file_id AND base.kind = 'class'
                          AND base.qname = json_extract(r.meta, '$.listClass')
      JOIN _ancestors a    ON a.ancestor = base.id
      JOIN scopes lsc      ON lsc.symbol_id = a.child
      JOIN refs l          ON l.scope_id = lsc.id AND l.role = 'new'
                          AND json_extract(l.meta, '$.listedIn') = json_extract(r.meta, '$.staticList')
                          AND l.resolved_symbol IS NOT NULL
     WHERE r.role = 'new' AND json_extract(r.meta, '$.staticList') IS NOT NULL
  `);
  for (const [type, dst] of [
    ['constructs', 'x.dst'],
    ['calls', 'i.init'],
  ] as const) {
    raw.exec(`
      INSERT INTO edges (src, dst, type, confidence, weight, meta)
      SELECT src, dst, '${type}', MAX(confidence), COUNT(*),
             json_object('dispatch', 'override', 'call_sites', json_group_array(
               json_object('path', path, 'line', line, 'col', col, 'off', off)
             ))
        FROM (
          -- One call site per loop, however many subclasses list the class.
          SELECT x.src AS src, ${dst} AS dst, MAX(x.confidence) AS confidence,
                 x.path AS path, x.line AS line, x.col AS col, x.off AS off
            FROM _late_list x
            ${type === 'calls' ? 'JOIN _init i ON i.type_id = x.dst' : ''}
           WHERE x.src != ${dst}
           GROUP BY x.src, ${dst}, x.off
        )
       GROUP BY src, dst
      ON CONFLICT(src, dst, type) DO UPDATE SET
        confidence = excluded.confidence,
        meta = json_set(edges.meta, '$.dispatch', 'override')
       WHERE edges.confidence < excluded.confidence
    `);
  }
  raw.exec(`
    INSERT OR IGNORE INTO deps (file_id, depends_on)
    SELECT DISTINCT file_id, list_file FROM _late_list WHERE list_file != file_id
  `);
}

/**
 * Which files each file's resolution depended on.
 *
 * Derived from what actually resolved, which is more precise than import
 * statements and is exactly the dependency that matters for relinking.
 */
/**
 * Which files a file depends on.
 *
 * A resolved reference is one kind of evidence and was for a while the only
 * kind, which understated the answer wherever a file imports without calling.
 * `requests/__init__.py` imports all eight functions of `api.py` and calls none
 * of them -- it is a re-export barrel -- and `api.py` came out with no dependent
 * at all, though every one of those bindings had resolved to a symbol in it. The
 * import *is* the dependency: deleting `api.py` breaks `__init__.py` whether or
 * not anything there calls into it.
 *
 * Only `import` and `use` bindings. A parameter or an assignment binds a name to
 * something too, but it does not make this file depend on another one.
 */
export function buildDeps(raw: Raw): void {
  // Edges no single reference resolved to: an override a call dispatches to, a
  // constructor a construction runs. The caller depends on the file declaring
  // the target all the same -- moving that class to another parent must relink
  // the caller that dispatched into it.
  raw.exec(`
    INSERT OR IGNORE INTO deps (file_id, depends_on)
    SELECT DISTINCT a.file_id, b.file_id
      FROM symbols a
      JOIN _target_files t ON t.file_id = a.file_id
      JOIN edges e         ON e.src = a.id AND e.type = 'calls'
      JOIN symbols b       ON b.id = e.dst
     WHERE b.file_id != a.file_id
  `);

  raw.exec(`
    INSERT OR IGNORE INTO deps (file_id, depends_on)
    SELECT DISTINCT r.file_id, s.file_id
      FROM refs r
      JOIN _target_files t ON r.file_id = t.file_id
      JOIN symbols s ON s.id = r.resolved_symbol
     WHERE r.resolved_symbol IS NOT NULL AND s.file_id != r.file_id
  `);

  raw.exec(`
    INSERT OR IGNORE INTO deps (file_id, depends_on)
    SELECT DISTINCT sc.file_id, s.file_id
      FROM bindings b
      JOIN scopes sc ON sc.id = b.scope_id
      JOIN _target_files t ON sc.file_id = t.file_id
      JOIN symbols s ON s.id = b.target_symbol
     WHERE b.kind IN ('import','use') AND b.target_symbol IS NOT NULL
       AND s.file_id != sc.file_id
  `);

  // The specifier alone, for the imports whose *symbol* resolves elsewhere or
  // nowhere. `import requests` binds a module and no symbol at all;
  // `from .compat import urlparse` inside requests binds a name that compat.py
  // re-exports from the standard library. Both files depend on the file the
  // specifier names regardless, and that is a fact about the import statement,
  // not about where the name finally lives. `_modfile` already holds the
  // answer -- it is how an import knows which file to look in.
  raw.exec(`
    INSERT OR IGNORE INTO deps (file_id, depends_on)
    SELECT DISTINCT sc.file_id, m.file_id
      FROM _modfile m
      JOIN bindings b ON b.rowid = m.rid
      JOIN scopes sc  ON sc.id = b.scope_id
      JOIN _target_files t ON sc.file_id = t.file_id
     WHERE sc.file_id != m.file_id
  `);
}
