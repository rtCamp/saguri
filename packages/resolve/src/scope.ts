import { MAX_CHAIN_DEPTH, type Raw, type Statement } from './sql.ts';
import type { ResolveOptions } from './index.ts';

/** The names this batch changed, plus the files already known to depend on them. */
function recordChangedNames(raw: Raw, changes: ResolveOptions['changes'], insert: Statement): void {
  raw.exec('DROP TABLE IF EXISTS _changed_names');
  raw.exec('CREATE TEMP TABLE _changed_names(lang TEXT,name TEXT,qname TEXT,PRIMARY KEY(lang,name,qname))');
  if (changes) {
    for (const path of changes.dependents) insert.run(path);
    const add = raw.prepare('INSERT OR IGNORE INTO _changed_names VALUES(?,?,?)');
    for (const name of changes.names) add.run(name.lang, name.name, name.qname);
  } else {
    // Embedders without a parse delta get conservative file-level expansion.
    raw.exec(
      `INSERT OR IGNORE INTO _changed_names SELECT s.lang,s.name,s.qname FROM symbols s JOIN _target_files t ON t.file_id=s.file_id WHERE s.kind!='file'`,
    );
    raw.exec(`WITH RECURSIVE affected(id) AS (
      SELECT file_id FROM _target_files UNION SELECT d.file_id FROM deps d JOIN affected a ON d.depends_on=a.id
    ) INSERT OR IGNORE INTO _target_files SELECT id FROM affected`);
  }
  // PHP code may spell a changed name in another case.
  raw.exec(`INSERT OR IGNORE INTO _changed_names
    SELECT 'php', w.name, substr(n.qname, 1, length(n.qname) - length(n.name)) || w.name
      FROM _changed_names n JOIN (SELECT DISTINCT name FROM refs) w ON lower(w.name) = lower(n.name) AND w.name != n.name
     WHERE n.lang = 'php'`);
}

/**
 * Candidate populations affect successful and ambiguous lookups too, not
 * just names previously marked undeclared. Include receivers and binding
 * names so a new type can change member resolution without a direct call.
 */
function addFilesUsingChangedNames(raw: Raw): void {
  raw.exec(
    'DROP TABLE IF EXISTS _lookup_files; CREATE TEMP TABLE _lookup_files(file_id INTEGER PRIMARY KEY)',
  );
  raw.exec(`
    INSERT OR IGNORE INTO _lookup_files (file_id)
    SELECT DISTINCT r.file_id FROM _changed_names n JOIN refs r ON r.name=n.name
    JOIN _filegrp g ON g.file_id=r.file_id JOIN _langgroup l ON l.lang=n.lang AND l.grp=g.grp;
    INSERT OR IGNORE INTO _lookup_files (file_id)
    SELECT DISTINCT r.file_id FROM _changed_names n JOIN refs r ON r.receiver IN(n.name,n.qname)
    JOIN _filegrp g ON g.file_id=r.file_id JOIN _langgroup l ON l.lang=n.lang AND l.grp=g.grp;
    INSERT OR IGNORE INTO _lookup_files (file_id)
    SELECT DISTINCT sc.file_id FROM _changed_names n JOIN bindings b ON b.target_qname IN(n.name,n.qname)
    JOIN scopes sc ON sc.id=b.scope_id JOIN _filegrp g ON g.file_id=sc.file_id JOIN _langgroup l ON l.lang=n.lang AND l.grp=g.grp
  `);
  // A lookup change can alter an exported return type or a re-export. Follow
  // its existing dependents as well, without expanding from every edited file.
  raw.exec(`WITH RECURSIVE affected(id) AS (
    SELECT file_id FROM _lookup_files UNION SELECT d.file_id FROM deps d JOIN affected a ON d.depends_on=a.id
  ) INSERT OR IGNORE INTO _target_files SELECT id FROM affected`);
}

/**
 * A class whose declaration changed may now descend from different
 * classes. Calls on the current object in those classes, and in their
 * ancestors, dispatch into it -- and nothing there depends on this file yet.
 * The new parent is known only by name until this batch resolves it; above
 * it, the hierarchy is the one already resolved. The old parents' callers
 * depend on this file through the edges they had, and relink that way.
 */
function addAncestorsOfChangedClasses(raw: Raw): void {
  raw.exec(`
    WITH RECURSIVE up(sym, depth) AS (
      SELECT DISTINCT s.id, 1
        FROM refs r
        JOIN _target_files t ON t.file_id = r.file_id
        JOIN scopes sc       ON sc.id = r.scope_id
        JOIN symbols owner   ON owner.id = sc.symbol_id
        JOIN _changed_names n ON n.name = owner.name AND n.qname = owner.qname
        JOIN symbols s       ON s.kind IN ('class', 'interface', 'trait')
                            AND ((s.name = r.name
                                  AND (json_extract(r.meta, '$.qualified') IS NULL
                                       OR s.qname = json_extract(r.meta, '$.qualified')))
                                 -- Or through an import, aliased or not.
                                 OR s.qname IN (SELECT b.target_qname FROM bindings b
                                                  JOIN scopes bs ON bs.id = b.scope_id
                                                 WHERE bs.file_id = r.file_id AND b.local_name = r.name))
       WHERE r.role IN ('extends', 'implements')
      UNION
      SELECT p.resolved_symbol, u.depth + 1
        FROM up u
        JOIN scopes sc ON sc.symbol_id = u.sym
        JOIN refs p    ON p.scope_id = sc.id AND p.role IN ('extends', 'implements')
                      AND p.resolved_symbol IS NOT NULL
       WHERE u.depth < ${MAX_CHAIN_DEPTH}
    )
    INSERT OR IGNORE INTO _target_files SELECT DISTINCT s.file_id FROM up JOIN symbols s ON s.id = up.sym
  `);
}

/**
 * The answer *and* the evidence for it. Every key below is this resolver's own
 * derivation; the rest of meta -- argument counts, literal arguments, arity,
 * the qualified name -- came out of the parse and belongs to the index.
 * Leaving a derived key in place let the previous run gate this one: the
 * typed-receiver pass writes `$.external`, and three passes here skip a ref
 * that already has it, so a second resolve over one index read its
 * predecessor's conclusions as if they were facts about the source.
 */
function clearPreviousAnswers(raw: Raw): void {
  raw.exec(`
    UPDATE refs SET
      resolved_symbol = NULL,
      confidence = 0.0,
      meta = json_remove(meta, '$.external', '$.runtime', '$.undeclared', '$.candidates', '$.ambiguous', '$.candidateKind', '$.platform')
    WHERE file_id IN (SELECT file_id FROM _target_files)
      AND (resolved_symbol IS NOT NULL OR confidence != 0
        OR json_type(meta,'$.external') IS NOT NULL OR json_type(meta,'$.runtime') IS NOT NULL
        OR json_type(meta,'$.undeclared') IS NOT NULL OR json_type(meta,'$.candidates') IS NOT NULL
        OR json_type(meta,'$.ambiguous') IS NOT NULL OR json_type(meta,'$.candidateKind') IS NOT NULL
        OR json_type(meta,'$.platform') IS NOT NULL)
  `);
  raw.exec(`DELETE FROM deps WHERE file_id IN (SELECT file_id FROM _target_files)`);
  // Binding targets are resolver output too. Reset the bindings owned by this
  // relink batch so a reused index starts from the same parse facts as a fresh
  // one; resolveBindings reaches its own fixpoint below.
  raw.exec(`
    UPDATE bindings SET target_symbol = NULL
     WHERE target_symbol IS NOT NULL AND scope_id IN (
       SELECT sc.id FROM scopes sc JOIN _target_files t ON t.file_id = sc.file_id
     )
  `);
  raw.exec(`
    DELETE FROM edges WHERE type != 'contains' AND src IN (
      SELECT s.id FROM symbols s JOIN _target_files t ON s.file_id = t.file_id
    )
  `);
}

/**
 * Decide which files to resolve, and clear their prior results.
 *
 * A changed file invalidates its own references and those of every file that
 * depended on it -- not the whole repository, so an incremental index never
 * deletes and rebuilds every non-containment edge.
 */
export function scopeToFiles(
  raw: Raw,
  files: readonly string[] | undefined,
  changes: ResolveOptions['changes'],
): void {
  raw.exec(`DROP TABLE IF EXISTS _target_files`);
  raw.exec(`CREATE TEMP TABLE _target_files (file_id INTEGER PRIMARY KEY)`);

  if (files && files.length > 0 && !changes?.global) {
    const insert = raw.prepare(
      `INSERT OR IGNORE INTO _target_files (file_id) SELECT id FROM files WHERE path = ?`,
    );
    for (const path of files) insert.run(path);
    recordChangedNames(raw, changes, insert);
    addFilesUsingChangedNames(raw);
    addAncestorsOfChangedClasses(raw);
  } else {
    raw.exec(`INSERT INTO _target_files (file_id) SELECT id FROM files`);
  }

  clearPreviousAnswers(raw);
}

/** Every reference paired with each scope enclosing it, nearest first. */
function buildReferenceChains(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _chain`);
  raw.exec(`
    CREATE TEMP TABLE _chain AS
    WITH RECURSIVE chain(ref_id, scope_id, depth) AS (
      SELECT r.id, r.scope_id, 0
        FROM refs r JOIN _target_files t ON r.file_id = t.file_id
       WHERE r.scope_id IS NOT NULL
      UNION ALL
      SELECT c.ref_id, s.parent_id, c.depth + 1
        FROM chain c JOIN scopes s ON s.id = c.scope_id
       WHERE s.parent_id IS NOT NULL AND c.depth < ${MAX_CHAIN_DEPTH}
    )
    SELECT * FROM chain
  `);
  raw.exec(`CREATE INDEX _chain_ref ON _chain(ref_id, depth)`);
  raw.exec(`CREATE INDEX _chain_scope ON _chain(scope_id)`);
  // Receiver spellings are source facts. Materialize just their scope chains
  // once; inference changes binding types, not these keys or enclosing scopes.
  raw.exec('DROP TABLE IF EXISTS _receiver_chain');
  raw.exec(`CREATE TEMP TABLE _receiver_chain AS
    SELECT c.ref_id,c.scope_id,c.depth,r.receiver,
      json_extract(r.meta,'$.containerReceiver') container
    FROM _chain c JOIN refs r ON r.id=c.ref_id WHERE r.receiver IS NOT NULL`);
  raw.exec('CREATE INDEX _receiver_chain_ref ON _receiver_chain(ref_id,depth)');
}

/** Every scope paired with its ancestors, for resolving bindings. */
function buildScopeAncestors(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _sc`);
  raw.exec(`
    CREATE TEMP TABLE _sc AS
    WITH RECURSIVE up(scope_id, anc, depth) AS (
      SELECT sc.id, sc.id, 0
        FROM scopes sc JOIN _target_files t ON sc.file_id = t.file_id
      UNION ALL
      SELECT u.scope_id, s.parent_id, u.depth + 1
        FROM up u JOIN scopes s ON s.id = u.anc
       WHERE s.parent_id IS NOT NULL AND u.depth < ${MAX_CHAIN_DEPTH}
    )
    SELECT * FROM up
  `);
  raw.exec(`CREATE INDEX _sc_scope ON _sc(scope_id, depth)`);
  raw.exec(`CREATE INDEX _sc_anc ON _sc(anc)`);
}

/**
 * Nearest enclosing scope that a symbol owns, so a reference can be
 * attributed to the function it was written in.
 */
function buildScopeOwners(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _scope_owner`);
  raw.exec(`
    CREATE TEMP TABLE _scope_owner AS
    WITH RECURSIVE owners(scope_id,cur,depth) AS (
      SELECT id,id,0 FROM scopes WHERE file_id IN (SELECT file_id FROM _target_files)
        OR id IN (SELECT scope_id FROM refs WHERE role='return-type')
      UNION ALL SELECT o.scope_id,s.parent_id,o.depth+1 FROM owners o JOIN scopes s ON s.id=o.cur
        WHERE s.parent_id IS NOT NULL AND o.depth<${MAX_CHAIN_DEPTH}
    )
    SELECT u.scope_id AS scope_id, sc.symbol_id AS symbol_id, MIN(u.depth) AS depth
      FROM owners u JOIN scopes sc ON sc.id = u.cur
     WHERE sc.symbol_id IS NOT NULL
     GROUP BY u.scope_id
  `);
  raw.exec(`CREATE UNIQUE INDEX _owner_scope ON _scope_owner(scope_id)`);
}

export function buildScopeTables(raw: Raw): void {
  buildReferenceChains(raw);
  buildScopeAncestors(raw);
  buildScopeOwners(raw);
}

/**
 * Language id -> interop group, for every language present in the index.
 *
 * A language the caller said nothing about is its own group, so an unmapped
 * language can never widen the candidate set. Name-based fallback then only
 * considers candidates in the reference's own group. An earlier `_reflang`
 * table recorded this intent from the start and was never joined against, which
 * let a PHP call resolve to a Python class of the same name at the ambiguous
 * rung -- found by the ground-truth harness, not by reading the code.
 */
export function buildLanguageGroups(raw: Raw, interop: ReadonlyMap<string, string> | undefined): void {
  raw.exec(`DROP TABLE IF EXISTS _langgroup`);
  raw.exec(`CREATE TEMP TABLE _langgroup (lang TEXT PRIMARY KEY, grp TEXT NOT NULL)`);
  raw.exec(`INSERT INTO _langgroup (lang, grp) SELECT DISTINCT lang, lang FROM files WHERE lang IS NOT NULL`);

  if (interop) {
    const update = raw.prepare(`UPDATE _langgroup SET grp = ? WHERE lang = ?`);
    for (const [lang, group] of interop) update.run(group, lang);
  }

  // Resolved per file once, not per candidate row. As a correlated subquery
  // inside a join condition this is re-evaluated for every (ref, symbol) pair
  // considered, which took WordPress core from 8 seconds to not finishing.
  raw.exec(`DROP TABLE IF EXISTS _filegrp`);
  raw.exec(`
    CREATE TEMP TABLE _filegrp AS
    SELECT f.id AS file_id, COALESCE(g.grp, f.lang) AS grp,
      (f.lang='python' OR f.id IN (SELECT file_id FROM symbols WHERE kind='file' AND json_extract(meta,'$.module')=1)) AS is_module
      FROM files f LEFT JOIN _langgroup g ON g.lang = f.lang
  `);
  raw.exec(`CREATE UNIQUE INDEX _filegrp_file ON _filegrp(file_id)`);

  // The namespace each PHP file is written in, as a prefix like `App\`, or empty.
  // A file with several has no one answer and is left out.
  raw.exec(`DROP TABLE IF EXISTS _filens`);
  raw.exec(`CREATE TEMP TABLE _filens (file_id INTEGER PRIMARY KEY, prefix TEXT NOT NULL)`);
  raw.exec(`
    INSERT INTO _filens
    SELECT f.id, COALESCE(MIN(n.name) || '\\', '')
      FROM files f LEFT JOIN scopes n ON n.file_id = f.id AND n.kind = 'namespace'
     WHERE f.lang = 'php' GROUP BY f.id HAVING count(n.id) <= 1
  `);
}

/**
 * Symbols classified by what their name denotes.
 *
 * Kind matters for precision: a bare `is_singular()` should prefer the global
 * function over the same-named WP_Query method, and `new Foo` should prefer a
 * class over a function. Matching on name alone picks arbitrarily.
 */
export function buildSymbolTable(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _sym`);
  raw.exec(`
    CREATE TEMP TABLE _sym AS
    SELECT symbols.id, symbols.file_id, symbols.name, symbols.qname, symbols.lang, symbols.meta,
           symbols.scope_id, fg.grp AS grp, fg.is_module AS is_module,
           CASE symbols.kind
             WHEN 'function'  THEN 'function'
             WHEN 'method'    THEN 'method'
             WHEN 'class'     THEN 'type'
             WHEN 'interface' THEN 'type'
             WHEN 'trait'     THEN 'type'
             ELSE 'member'
           END AS klass,
           -- A member of no named type: an object literal's method. Reachable
           -- within its own file and nowhere else. See resolveByName.
           CASE WHEN symbols.kind = 'method' AND COALESCE(sc.kind, 'file') != 'class'
                THEN 1 ELSE 0 END AS filelocal
      FROM symbols
      JOIN _filegrp fg ON fg.file_id = symbols.file_id
      LEFT JOIN scopes sc ON sc.id = symbols.scope_id
     WHERE symbols.kind != 'file'
  `);
  // PHP reads a class, function or method name in any mix of cases, so a
  // declaration is also listed under each other spelling the code uses.
  raw.exec(`DROP TABLE IF EXISTS _spelling`);
  raw.exec(
    `CREATE TEMP TABLE _spelling (low TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (low, name)) WITHOUT ROWID`,
  );
  raw.exec(`INSERT INTO _spelling SELECT DISTINCT lower(name), name FROM refs
             WHERE file_id IN (SELECT id FROM files WHERE lang = 'php')`);
  raw.exec(`ALTER TABLE _sym ADD COLUMN respelled INTEGER NOT NULL DEFAULT 0`);
  raw.exec(`
    INSERT INTO _sym
    SELECT s.id, s.file_id, w.name, substr(s.qname, 1, length(s.qname) - length(s.name)) || w.name, s.lang, s.meta,
           s.scope_id, s.grp, s.is_module, s.klass, s.filelocal, 1
      FROM _sym s JOIN _spelling w ON w.low = lower(s.name) AND w.name != s.name
     WHERE s.lang = 'php' AND s.klass != 'member'
  `);
  raw.exec(`CREATE INDEX _sym_name ON _sym(name, klass, grp)`);
  raw.exec(`CREATE INDEX _sym_file ON _sym(file_id, name, klass)`);
  raw.exec(`CREATE INDEX _sym_qname ON _sym(qname)`);
  raw.exec(`CREATE INDEX _sym_scope ON _sym(scope_id, name)`);
  // `symbols.id` is the primary key on the real table, but a temp table built
  // with CREATE TABLE AS inherits no key, and three passes look a symbol up by
  // it: every typed receiver joins `_sym bt ON bt.id = v.target_symbol`. Without
  // this that join scans the whole symbol table once per receiver -- 316s of a
  // 321s resolve on a 200k-line tree, and invisible on a repository the size of
  // WordPress core because the scan is still small there.
  raw.exec(`CREATE INDEX _sym_id ON _sym(id)`);
  // Deliberately no ANALYZE here. Statistics on these temp tables look like the
  // obvious next step and are a coin flip on repository shape: with this index
  // already in place, `ANALYZE temp` takes a 200k-line synthetic tree from 67s
  // to 6s and takes WordPress core from 17s to 101s, while a full `ANALYZE`
  // does the reverse -- 100s on the synthetic tree, 17s on WordPress. Partial
  // statistics are the worst of it, because the planner then compares an
  // analysed temp table against an unanalysed real one. Nothing here is worth a
  // 6x regression on a real repository to win on a generated one.
}
