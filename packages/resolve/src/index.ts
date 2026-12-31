import type { GraphDb } from '@saguri/core';

/**
 * Reference resolution.
 *
 * Everything runs in SQL, batched over a set of files. The working set is one
 * batch of references plus indexed lookups, never the whole graph -- which is
 * what makes multi-million-LOC repositories viable without moving the resolver
 * to a native language.
 *
 * The ladder, highest confidence first. Each step only touches rows still
 * unresolved, so earlier steps win:
 *
 *   1.00  explicitly qualified in source (`\Foo\bar()`)
 *   0.95  a binding in the enclosing scope chain (`use`, parameter type, `self`)
 *   ----  an import naming another package: recorded as external and taken off
 *         the ladder entirely, because every rung below matches on a bare name
 *         and would happily return a local class that merely shares it
 *   0.92  a declaration in the enclosing scope chain (a local, a nested class)
 *   0.90  a receiver whose type is known
 *   0.89  a receiver that is itself a call, typed by what that call returns
 *   0.88  a member inherited from an ancestor class
 *   0.87  a receiver that names a class outright (`Crypto32::box_secretkey()`)
 *   0.86  the same, found on one of that class's ancestors
 *   0.80  declared in the same file, and the right kind of thing
 *   0.70  declared in the same file
 *   0.60  globally unique, and the right kind of thing
 *   0.45  globally unique
 *   0.25  ambiguous -- best candidate recorded, full candidate list in meta
 *
 * One kind of edge comes from no rung, because it is not an answer to "which
 * declaration does this name": a call on the object's own runtime class
 * (`$this->m()`, `static::m()`, `this.m()`, `self.m()`) also gets an edge to
 * every override of `m` in a descendant class, at OVERRIDE_DISPATCH_CONFIDENCE.
 * See buildOverrideEdges.
 *
 * Nothing is ever silently dropped. A reference that resolves to nothing keeps
 * its row at confidence 0, which is the queryable backlog showing where the
 * language and framework packs are still blind.
 */

/** Guard against pathological or cyclic scope and inheritance chains. */
const MAX_CHAIN_DEPTH = 64;
/**
 * How many times the typed rungs may re-run as inference feeds itself.
 *
 * A local typed by what a call returns can type the next call's receiver, so one
 * pass leaves a chain half-resolved. Bounded rather than run to exhaustion:
 * sodium_compat's carry arithmetic is the longest chain measured and converges
 * in three.
 */
const MAX_INFERENCE_ROUNDS = 4;
/** An ambiguous name records at most this many candidates. */
const MAX_AMBIGUOUS_CANDIDATES = 8;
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

export interface ResolveOptions {
  db: GraphDb;
  /** Resolve only these files and everything depending on them. Omit for all. */
  files?: readonly string[];
  /** Compared parse facts, collected before deletion can erase dependencies. */
  changes?: {
    names: readonly { lang: string; name: string; qname: string }[];
    dependents: readonly string[];
    global: boolean;
  };
  /**
   * Language id -> interop group, from `Registry.languageInterop()`.
   *
   * Name-based fallback only considers candidates in the ref's own group, so a
   * PHP call cannot land on a Python class of the same name. Omitted, every
   * language is its own group -- strict, which is the safe default; passing the
   * registry's map is what lets TypeScript reach a JavaScript symbol.
   */
  interop?: ReadonlyMap<string, string>;
  /**
   * Language id -> receiver names belonging to the runtime or a ubiquitous
   * external library, from `Registry.vocabularyByLanguage()`.
   *
   * A call on one of these is external, and saying so is the difference between
   * `Math.round( x )` abstaining and reaching a `round:` written in an object
   * literal further down the same file.
   */
  globals?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Language id -> names the language itself defines, from
   * `Registry.vocabularyByLanguage()`.
   *
   * Used for one thing: a bare call to `substr` is PHP's `substr`, and must not
   * be handed a candidate list because sodium_compat happens to declare a
   * `Util::substr`. The confident rungs are unaffected -- a repository that
   * really does declare one function of that name still resolves to it.
   */
  builtins?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Declarations of the platform a repository runs on, from
   * `Registry.platforms()`, for when the platform itself is not in the tree.
   *
   * A reference still unresolved after every rung, whose name the platform
   * declares, is marked `$.platform` and gets a `platform` edge to a leaf node
   * `platform:<id>:<qname>` -- so a trace ends at the platform call instead of
   * stopping silently, and the blind-spot tiers stop counting it. A catalog
   * applies only when the index references one of its markers and declares
   * fewer than half of its functions: an index of the platform itself resolves
   * those names to real symbols.
   */
  platforms?: readonly PlatformDeclarations[];
  /**
   * First-party module prefixes, from `Registry.moduleMap(root)`: composer.json's
   * psr-4 map, tsconfig's path aliases.
   *
   * Without them, `@/lib/util` and `App\Models\User` name no directory in the
   * index and read as dependencies -- which takes real first-party references
   * off the ladder.
   */
  moduleMap?: readonly {
    readonly prefix: string;
    readonly directory: string;
    readonly sourceRoot?: string;
  }[];
  onProgress?: (phase: string) => void;
}

export interface ResolveReport {
  paths: string[];
  filesResolved: number;
  refsConsidered: number;
  resolved: number;
  unresolved: number;
  /** Unresolved because the target lives in a dependency, with evidence. */
  external: number;
  /** Member refs dropped because the receiver's type did not contain the member. */
  receiverExternal: number;
  /** Member refs dropped because the receiver is a runtime or library global. */
  runtimeReceiver: number;
  /** Unresolved because a platform catalog declares the name. */
  platform: number;
  ambiguous: number;
  edges: number;
  byConfidence: Record<string, number>;
  seconds: number;
}

type Raw = GraphDb['db'];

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
const RESOLVER_EDGE_TYPES = [...new Set(Object.values(ROLE_TO_EDGE))];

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
function applyPass(raw: Raw, select: string, confidence: number): void {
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
function applyBindingPass(raw: Raw, select: string): void {
  raw.exec(`DROP TABLE IF EXISTS _bhit`);
  raw.exec(`CREATE TEMP TABLE _bhit AS ${select}`);
  raw.exec(`CREATE UNIQUE INDEX _bhit_rid ON _bhit(rid)`);
  raw.exec(`
    UPDATE bindings SET target_symbol = (SELECT sym FROM _bhit WHERE _bhit.rid = bindings.rowid)
    WHERE rowid IN (SELECT rid FROM _bhit)
  `);
  raw.exec(`DROP TABLE IF EXISTS _bhit`);
}

export function resolve(options: ResolveOptions): ResolveReport {
  const started = performance.now();
  const { db } = options;
  const raw = db.db;
  const progress = (phase: string) => options.onProgress?.(phase);

  const report: ResolveReport = {
    paths: [],
    filesResolved: 0,
    refsConsidered: 0,
    resolved: 0,
    unresolved: 0,
    external: 0,
    receiverExternal: 0,
    runtimeReceiver: 0,
    platform: 0,
    ambiguous: 0,
    edges: 0,
    byConfidence: {},
    seconds: 0,
  };

  let relatedChanged = false;
  db.transaction(() => {
    // Before scoping: deciding which files this batch must revisit uses the same
    // interop-group rule the resolution rungs use.
    buildLanguageGroups(raw, options.interop);

    // Whether a catalog applies depends on the whole index, so a change in that
    // answer revisits every file rather than only the edited ones.
    const platforms = activePlatforms(raw, options.platforms);
    const platformKey = JSON.stringify(platforms.map((p) => `${p.id}@${p.version}`));
    const platformChanged = (db.getMeta('platforms') ?? '[]') !== platformKey;
    scopeToFiles(
      raw,
      platformChanged ? undefined : options.files,
      platformChanged ? undefined : options.changes,
    );
    report.paths = (
      raw
        .prepare('SELECT f.path FROM files f JOIN _target_files t ON t.file_id=f.id ORDER BY f.path')
        .all() as { path: string }[]
    ).map((row) => row.path);
    report.filesResolved = count(raw, `SELECT count(*) c FROM _target_files`);
    report.refsConsidered = count(
      raw,
      `SELECT count(*) c FROM refs WHERE file_id IN (SELECT file_id FROM _target_files)`,
    );

    progress('scope chains');
    buildScopeTables(raw);

    progress('symbol table');
    buildSymbolTable(raw);

    // Must precede binding resolution: it decides which import specifiers may
    // be satisfied by a repository symbol at all.
    buildExternalModules(raw, options.moduleMap);
    const locate = specifierResolver(raw, options.moduleMap);
    resolveImportedFiles(raw, locate);
    followReexports(raw, locate);

    progress('bindings');
    resolveBindings(raw);

    progress('globals');
    typeGlobals(raw, platforms);
    // Inferred types live here, never in the bindings table: an inference is
    // this run's derivation, and writing it back would make the next run start
    // from a different index than a fresh one -- which is exactly the
    // convergence the incremental design promises.
    raw.exec(`DROP TABLE IF EXISTS _inferred`);
    raw.exec(`
      CREATE TEMP TABLE _inferred (
        scope_id INTEGER NOT NULL, local_name TEXT NOT NULL,
        target_qname TEXT, target_symbol TEXT,
        PRIMARY KEY (scope_id, local_name)
      )
    `);
    buildReceivers(raw);

    progress('qualified names');
    resolveQualified(raw);

    progress('scope bindings');
    resolveViaBindings(raw);
    resolveModuleMembers(raw, locate);

    // As soon as binding evidence exists, and before any pass that matches on
    // a bare name: an import naming another package is a fact about this
    // reference, and every later rung is a guess next to it.
    progress('imports');
    report.external = markExternal(raw);

    progress('enclosing scopes');
    resolveInScope(raw);
    buildCallShapes(raw);
    buildStaticCandidates(raw);

    // The typed rungs run to a fixpoint, because a type can arrive from the
    // round before it: `$carry10 = $s10->shiftRight(21)` types `$carry10` only
    // once the call on `$s10` has resolved, and `$s10` was typed the same way one
    // statement earlier. Bounded, and it stops as soon as a round propagates
    // nothing.
    inferTypes(raw, progress, true);

    resolveReturnedNames(raw);

    // After the rungs that use the receiver's type, before the rungs that match
    // on a bare name and would happily ignore it.
    progress('typed receivers that missed');
    report.receiverExternal = markTypedReceiverMisses(raw);

    progress('runtime receivers');
    report.runtimeReceiver = markRuntimeReceivers(raw, options.globals);
    report.runtimeReceiver += markUntypedGlobalReceivers(raw);

    progress('namespace objects');
    resolveNamespaceObjects(raw);

    resolveByName(raw, progress);

    progress('unrelated packages');
    const related = dropUnrelatedGuesses(raw, options.platforms);
    relatedChanged = options.files !== undefined && db.getMeta('related_packages') !== related;
    db.setMeta('related_packages', related);

    // Again, now that the name rungs have answered. A local typed by what a
    // call returns needs that call resolved first, and plenty of calls only
    // resolve on a name rung -- sodium_compat's `$carry10 = $s10->shiftRight(21)`
    // is one. This round can only fill in references still unresolved, so an
    // answer already given is never revisited.
    inferTypes(raw, progress, false);

    progress('ambiguous candidates');
    report.ambiguous = recordAmbiguous(raw, options.builtins);

    progress('undeclared names');
    markUndeclared(raw);

    progress('platform names');
    report.platform = markPlatform(raw);

    progress('edges');
    buildEdges(raw);
    buildPlatformEdges(raw);

    progress('constructors');
    buildInitializerEdges(raw);

    progress('override dispatch');
    buildOverrideEdges(raw);
    buildLateBoundListEdges(raw);

    progress('dependencies');
    buildDeps(raw);

    report.resolved = count(
      raw,
      `SELECT count(*) c FROM refs WHERE resolved_symbol IS NOT NULL
        AND file_id IN (SELECT file_id FROM _target_files)`,
    );
    report.unresolved = report.refsConsidered - report.resolved;
    report.edges = count(
      raw,
      `SELECT count(*) c FROM edges WHERE type IN (${RESOLVER_EDGE_TYPES.map((t) => `'${t}'`).join(',')})`,
    );
    report.byConfidence = confidenceHistogram(raw);

    dropTemp(raw);
    db.setMeta('platforms', platformKey);
    db.setMeta('resolved_at', String(Date.now()));
  });

  // Which packages use each other decides guesses in files this batch left alone.
  if (relatedChanged) {
    const { files: _files, changes: _changes, ...whole } = options;
    return resolve(whole);
  }
  report.seconds = (performance.now() - started) / 1000;
  return report;
}

// ---------------------------------------------------------------------------

/**
 * Decide which files to resolve, and clear their prior results.
 *
 * A changed file invalidates its own references and those of every file that
 * depended on it -- not the whole repository, so an incremental index never
 * deletes and rebuilds every non-containment edge.
 */
function scopeToFiles(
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
    // Candidate populations affect successful and ambiguous lookups too, not
    // just names previously marked undeclared. Include receivers and binding
    // names so a new type can change member resolution without a direct call.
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
    // A class whose declaration changed may now descend from different
    // classes. Calls on the current object in those classes, and in their
    // ancestors, dispatch into it -- and nothing there depends on this file yet.
    // The new parent is known only by name until this batch resolves it; above
    // it, the hierarchy is the one already resolved. The old parents' callers
    // depend on this file through the edges they had, and relink that way.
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
  } else {
    raw.exec(`INSERT INTO _target_files (file_id) SELECT id FROM files`);
  }

  // The answer *and* the evidence for it. Every key below is this resolver's own
  // derivation; the rest of meta -- argument counts, literal arguments, arity,
  // the qualified name -- came out of the parse and belongs to the index.
  // Leaving a derived key in place let the previous run gate this one: the
  // typed-receiver pass writes `$.external`, and three passes here skip a ref
  // that already has it, so a second resolve over one index read its
  // predecessor's conclusions as if they were facts about the source.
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

function buildScopeTables(raw: Raw): void {
  // Every reference paired with each scope enclosing it, nearest first.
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

  // Every scope paired with its ancestors, for resolving bindings.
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

  // Nearest enclosing scope that a symbol owns, so a reference can be
  // attributed to the function it was written in.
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
function buildLanguageGroups(raw: Raw, interop: ReadonlyMap<string, string> | undefined): void {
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
function buildSymbolTable(raw: Raw): void {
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

/** A literal assigned to a stable dotted object path, used across files. */
function resolveNamespaceObjects(raw: Raw): void {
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
    const after = count(raw, `SELECT count(*) c FROM bindings WHERE target_symbol IS NOT NULL`);
    if (after === before) break;
  }
}

/**
 * The file each import binding's specifier names.
 *
 * Recorded before binding resolution, so a name can be looked up *in the module
 * it was imported from* rather than anywhere in the repository. This is the
 * difference between import resolution and name matching, and in a monorepo it
 * is the difference between a right answer and a confident wrong one.
 */
function resolveImportedFiles(raw: Raw, locate: SpecifierResolver): void {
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
const IN_REPO_BINDING = `(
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
const NAME_FALLBACK_ALLOWED = `(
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
function typeGlobals(raw: Raw, platforms: readonly PlatformDeclarations[]): void {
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

function resolveBindings(raw: Raw): void {
  for (let round = 0; round < MAX_CHAIN_DEPTH; round++) {
    const before = count(raw, `SELECT count(*) c FROM bindings WHERE target_symbol IS NOT NULL`);
    resolveBindingRound(raw);
    const after = count(raw, `SELECT count(*) c FROM bindings WHERE target_symbol IS NOT NULL`);
    if (after === before) break;
  }
}

function resolveBindingRound(raw: Raw): void {
  // The module the import names, first. A symbol of that name *in that file* is
  // an answer; the same name anywhere in the repository is a guess.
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
function buildReceivers(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _recv`);
  // Bindings the packs recorded, plus this run's inferences. A type written down
  // at the site beats an inferred one, and a typed row beats an untyped one.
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

/**
 * Not a name written as global, like PHP's `\count()` or `\RuntimeException`.
 * It means that one declaration, so a same-named symbol elsewhere is never it.
 */
const NOT_GLOBAL = `COALESCE(instr(json_extract(r.meta, '$.qualified'), '\\'), 1) != 0`;

/**
 * Whether a bare name in this file can mean the function or class `s`. PHP only
 * looks in the file's own namespace and the global one, so `json_decode()` is
 * never `Vendor\Http\json_decode`. Imports have had their turn by now.
 */
const nameable = (file: string): string => `(s.klass NOT IN ('function', 'type') OR NOT EXISTS (
  SELECT 1 FROM _filens n WHERE n.file_id = ${file} AND s.qname NOT IN (s.name, n.prefix || s.name)))`;

/** PHP ignores case, so `new WP_Scripts()` and `wp_scripts()` are spelled alike: one is a class, the other a function.
 * A class can also give a constant and a method one name, and a call only ever reaches the method. */
const KIND_FITS = `(s.lang <> 'php' OR r.role IN ('read','write') OR s.klass = 'member' AND r.role <> 'call'
  OR s.klass = CASE WHEN r.role <> 'call' THEN 'type' WHEN r.receiver IS NULL THEN 'function' ELSE 'method' END)`;

function resolveQualified(raw: Raw): void {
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
function resolveViaBindings(raw: Raw): void {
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
 * `from app.api import helpers` then `helpers.run()`: when the import names a
 * file and not something declared in one, its members are what that file
 * declares or imports.
 */
function resolveModuleMembers(raw: Raw, locate: SpecifierResolver): void {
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

/** A binding `p` whose value the code around it does not state: a parameter, or a name taken out of an object. */
const NO_KNOWN_VALUE = `(p.kind IN ('param','prop') OR p.kind IN ('alias','assign') AND p.target_qname IS NULL)`;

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
function resolveInScope(raw: Raw): void {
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
function resolveReturnedNames(raw: Raw): void {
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

/** `$this->run()`, `self::make()`, and any parameter with a type hint. */
function resolveTypedReceivers(raw: Raw, revisitWeak = false): void {
  applyPass(
    raw,
    `
    SELECT v.ref_id AS ref_id, MIN(s.id) AS sym
      FROM _recv v
      CROSS JOIN refs r     ON r.id = v.ref_id
                     AND (r.resolved_symbol IS NULL${revisitWeak ? ` OR r.confidence < 0.90` : ``})
      CROSS JOIN _sym bt    ON bt.id = v.target_symbol
      CROSS JOIN scopes csc ON csc.symbol_id = bt.id
      CROSS JOIN _sym s     ON s.scope_id = csc.id AND s.name = r.name AND ${KIND_FITS}
     GROUP BY v.ref_id
  `,
    0.9,
  );
}

/**
 * An indexed access on a typed PHP ArrayAccess object returns what its
 * `offsetGet` declaration says. This models the container class, not a blanket
 * assumption that every native PHP array is homogeneous.
 */
function resolveElementReceivers(raw: Raw, revisitWeak = false): void {
  applyPass(
    raw,
    `
    SELECT v.ref_id AS ref_id, MIN(member.id) AS sym
      FROM _recv v
      JOIN refs r ON r.id = v.ref_id
                 AND json_extract(r.meta, '$.containerReceiver') IS NOT NULL
                 AND (r.resolved_symbol IS NULL${revisitWeak ? ` OR r.confidence < 0.90` : ``})
      JOIN _sym container ON container.id = v.target_symbol
      JOIN scopes csc ON csc.symbol_id = container.id
      JOIN _sym getter ON getter.scope_id = csc.id AND getter.name = 'offsetGet'
      JOIN _rettype rt ON rt.sym = getter.id
      JOIN scopes esc ON esc.symbol_id = rt.type_sym
      JOIN _sym member ON member.scope_id = esc.id AND member.name = r.name
     GROUP BY v.ref_id
  `,
    0.9,
  );
}

/**
 * `class Child extends Base` in the same namespace has no `use` binding, so it
 * only resolves by name. That has to happen before the hierarchy is built from
 * these references, or _ancestors is empty and no inherited member resolves.
 */
function resolveTypeNames(raw: Raw): void {
  const TYPE_ROLES = `('new','extends','implements','return-type')`;
  applyPass(
    raw,
    `
    SELECT r.id AS ref_id, MIN(s.id) AS sym
      FROM refs r
      JOIN _target_files t ON r.file_id = t.file_id
      JOIN _sym s ON s.name = r.name AND s.klass = 'type' AND s.file_id = r.file_id
     WHERE r.resolved_symbol IS NULL AND r.role IN ${TYPE_ROLES} AND ${NOT_GLOBAL} AND ${nameable('r.file_id')}
       AND json_extract(r.meta, '$.external') IS NULL
     GROUP BY r.id HAVING count(DISTINCT s.id) = 1
  `,
    0.6,
  );

  applyPass(
    raw,
    `
    SELECT r.id AS ref_id, MIN(s.id) AS sym
      FROM refs r
      JOIN _filegrp fg ON fg.file_id = r.file_id
      JOIN _target_files t ON r.file_id = t.file_id
      JOIN _sym s ON s.name = r.name AND s.klass = 'type' AND s.grp = fg.grp
     WHERE r.resolved_symbol IS NULL AND r.role IN ${TYPE_ROLES} AND ${NOT_GLOBAL} AND ${nameable('r.file_id')}
       AND json_extract(r.meta, '$.external') IS NULL
       AND (s.file_id=r.file_id OR (s.is_module=0 AND fg.is_module=0))
     GROUP BY r.id HAVING count(DISTINCT s.id) = 1
  `,
    0.55,
  );
}

/**
 * The class hierarchy, from resolved extends/implements references.
 *
 * Only parents this pass can have settled: a relink also sees the guesses an
 * earlier run left in files it does not revisit.
 * `rank` orders where an inherited member is looked up: nearest first, a trait
 * before the parent class, and an interface, which holds no code, after both.
 * Parents equally near are looked up in the order the class names them.
 */
function buildAncestors(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _parent`);
  raw.exec(`
    CREATE TEMP TABLE _parent AS
    SELECT owner.id AS child, p.id AS ancestor, ROW_NUMBER() OVER (PARTITION BY owner.id ORDER BY MIN(r.off)) / 100.0 AS place
      FROM refs r
      JOIN scopes sc  ON sc.id = r.scope_id
      JOIN _sym owner ON owner.id = sc.symbol_id
      JOIN _sym p     ON p.id = r.resolved_symbol
     WHERE r.role IN ('extends','implements') AND r.confidence >= 0.5
     GROUP BY owner.id, p.id
  `);
  raw.exec(`CREATE INDEX _parent_child ON _parent(child)`);

  raw.exec(`DROP TABLE IF EXISTS _ancestors`);
  raw.exec(`
    CREATE TEMP TABLE _ancestors AS
    WITH RECURSIVE up(child, ancestor, depth, place) AS (
      SELECT child, ancestor, 1, place FROM _parent
      UNION
      SELECT u.child, p.ancestor, u.depth + 1, u.place + p.place / pow(100, u.depth)
        FROM up u JOIN _parent p ON p.child = u.ancestor
       WHERE u.depth < ${MAX_CHAIN_DEPTH}
    )
    SELECT child, ancestor, MIN(depth) AS depth,
           MIN(depth * 2 + place) + CASE k.kind WHEN 'trait' THEN 0 WHEN 'interface' THEN ${MAX_CHAIN_DEPTH * 4} ELSE 1 END AS rank
      FROM up JOIN symbols k ON k.id = ancestor GROUP BY child, ancestor
  `);
  raw.exec(`CREATE INDEX _anc_child ON _ancestors(child, depth)`);
}

/** `$this->log->write()` where a parent class states what `$this->log` holds. */
function typeInheritedProperties(raw: Raw): number {
  return Number(
    raw
      .prepare(
        `
    INSERT OR IGNORE INTO _recv (ref_id, target_symbol, target_qname, kind, name)
    SELECT r.id, b.target_symbol, b.target_qname, b.kind, b.local_name
      FROM refs r
      JOIN _target_files t ON t.file_id = r.file_id
      JOIN _chain c        ON c.ref_id = r.id
      JOIN scopes sc       ON sc.id = c.scope_id AND sc.kind = 'class'
      CROSS JOIN _ancestors a    ON a.child = sc.symbol_id
      CROSS JOIN scopes asc      ON asc.symbol_id = a.ancestor
      CROSS JOIN bindings b      ON b.scope_id = asc.id AND b.local_name = r.receiver
     WHERE (r.receiver LIKE '$this->%' OR r.receiver LIKE 'this.%' OR r.receiver LIKE 'self.%')
     ORDER BY c.depth, a.rank
  `,
      )
      .run().changes,
  );
}

/**
 * `$this->model->term->save()` and `shop()->cart->add()`: the class of the
 * object holding the property, or a parent of it, states what the property is.
 */
function typeNestedProperties(raw: Raw): number {
  return Number(
    raw
      .prepare(
        `
    INSERT OR IGNORE INTO _recv (ref_id, target_symbol, target_qname, kind, name)
    WITH nested AS MATERIALIZED (
      SELECT r.id AS ref_id, r.file_id, json_extract(r.meta, '$.holderRefOff') AS holder_off,
             substr(r.receiver, 1, length(p.path) - 2) AS holder, '$this->' || substr(r.receiver, length(p.path) + 1) AS prop
        FROM refs r
        JOIN _target_files t ON t.file_id = r.file_id
        JOIN (SELECT id, rtrim(receiver, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_') AS path
                FROM refs WHERE receiver LIKE '%->%') p ON p.id = r.id
       WHERE r.role = 'call' AND r.resolved_symbol IS NULL AND p.path LIKE '%->' AND p.path != '$this->'
         AND r.id NOT IN (SELECT ref_id FROM _recv)
    ), held AS (
      SELECT n.ref_id, n.prop, (
               SELECT b.target_symbol FROM _chain c JOIN _bind b ON b.scope_id = c.scope_id AND b.local_name = n.holder
                WHERE c.ref_id = n.ref_id ORDER BY c.depth, b.target_symbol IS NULL, b.inferred LIMIT 1) AS type_sym
        FROM nested n WHERE n.holder_off IS NULL
      UNION ALL
      SELECT n.ref_id, n.prop, rt.type_sym
        FROM nested n
        CROSS JOIN refs i ON i.file_id = n.file_id AND i.off = n.holder_off
        JOIN _rettype rt  ON rt.sym = i.resolved_symbol
    )
    SELECT h.ref_id, b.target_symbol, b.target_qname, b.kind, b.local_name
      FROM held h
      JOIN (SELECT child, ancestor, rank FROM _ancestors UNION ALL SELECT id, id, 0 FROM symbols WHERE kind = 'class') a ON a.child = h.type_sym
      JOIN scopes asc ON asc.symbol_id = a.ancestor
      JOIN bindings b ON b.scope_id = asc.id AND b.local_name = h.prop
     WHERE h.type_sym IS NOT NULL
     ORDER BY a.rank
  `,
      )
      .run().changes,
  );
}

/** `abstract function get();` only asks for a `get`, so one with code comes first. */
const NO_CODE = `CASE WHEN (SELECT signature FROM symbols WHERE id = s.id) LIKE '%abstract %function%' THEN ${MAX_CHAIN_DEPTH * 2} ELSE 0 END`;

/** A member missing from the receiver's own class, found on an ancestor. */
function resolveInherited(raw: Raw, revisitWeak = false): void {
  applyPass(
    raw,
    `
    SELECT v.ref_id AS ref_id, s.id AS sym, MIN(a.rank + ${NO_CODE}) AS d
      FROM _recv v
      JOIN refs r       ON r.id = v.ref_id
                       AND (r.resolved_symbol IS NULL${revisitWeak ? ` OR r.confidence < 0.88` : ``})
      JOIN _sym bt      ON bt.id = v.target_symbol
      CROSS JOIN _ancestors a ON a.child = bt.id
      CROSS JOIN scopes asc   ON asc.symbol_id = a.ancestor
      CROSS JOIN _sym s       ON s.scope_id = asc.id AND s.name = r.name AND ${KIND_FITS}
     GROUP BY v.ref_id
  `,
    0.88,
  );
}

/**
 * The typed rungs, run until inference stops feeding itself.
 *
 * `first` builds the tables that only need building once -- the type references
 * the hierarchy is derived from, and the hierarchy itself.
 */
function inferTypes(raw: Raw, progress: (phase: string) => void, first: boolean): void {
  for (let round = 0; round < MAX_INFERENCE_ROUNDS; round++) {
    // Every pass gets a label in every round. Two of these used to run inside
    // the previous pass's label, which hid where the time went: a profile
    // blamed `type names` for 290s of a 337s resolve, and `type names` had
    // nothing to do at all.
    progress('return type table');
    buildReturnTypes(raw, first ? 0.5 : 0.45);

    progress('container element receivers');
    resolveElementReceivers(raw, !first);

    progress('typed receivers');
    resolveTypedReceivers(raw, !first);

    if (first && round === 0) {
      // Type references must resolve before the hierarchy is built from them.
      progress('type names');
      resolveTypeNames(raw);

      progress('ancestors');
      buildAncestors(raw);
    }
    if (typeInheritedProperties(raw) + typeNestedProperties(raw) > 0) resolveTypedReceivers(raw, !first);

    progress('inherited members');
    resolveInherited(raw, !first);

    // Needs _ancestors, so it runs with the inherited pass rather than with the
    // typed-receiver pass it belongs to on the ladder.
    progress('class receivers');
    resolveStaticReceivers(raw);

    progress('chained receivers');
    resolveChainedReceivers(raw);

    progress('return types');
    if (propagateReturnTypes(raw) === 0) break;
    buildReceivers(raw);
  }
}

/**
 * A receiver that is a class name, not a variable.
 *
 * `ParagonIE_Sodium_Crypto32::box_secretkey($keypair)` states its target
 * exactly, and nothing bound the name `ParagonIE_Sodium_Crypto32` -- so every
 * pass above skips it and the name rungs see a bare `box_secretkey`, which
 * `ParagonIE_Sodium_Crypto` also declares. The receiver is the answer, and it is
 * written at the call site.
 *
 * Only a receiver *nothing binds* is read this way: a binding is stronger
 * evidence and has already been tried. In PHP the two cases cannot even collide
 * (a variable starts with `$`); in JavaScript and Python a local could shadow a
 * class name, and if one does, its binding wins here.
 *
 * The type must be unambiguous -- declared in this file, in its PHP namespace,
 * or unique in the interop group. Otherwise this abstains, because picking one
 * is exactly the guess the ladder below already makes worse.
 */
function buildStaticCandidates(raw: Raw): void {
  raw.exec('DROP TABLE IF EXISTS _static_candidates');
  raw.exec(`
    CREATE TEMP TABLE _static_candidates AS
    WITH candidates AS (
      SELECT r.id ref_id, t.id sym, t.file_id = r.file_id local, t.qname = n.prefix || t.name near
        FROM refs r
        JOIN _target_files tf ON tf.file_id = r.file_id
        JOIN _filegrp fg ON fg.file_id = r.file_id
        LEFT JOIN _filens n ON n.file_id = r.file_id
        JOIN _sym t ON t.klass = 'type' AND t.grp = fg.grp
                   AND t.name = r.receiver
                   AND (t.file_id=r.file_id OR (t.is_module=0 AND fg.is_module=0))
                   AND (n.prefix IS NULL OR t.qname IN (t.name, n.prefix || t.name))
       WHERE r.receiver IS NOT NULL
      UNION ALL
      SELECT r.id ref_id, t.id sym, t.file_id = r.file_id local, t.qname = n.prefix || t.name near
        FROM refs r
        JOIN _target_files tf ON tf.file_id = r.file_id
        JOIN _filegrp fg ON fg.file_id = r.file_id
        LEFT JOIN _filens n ON n.file_id = r.file_id
        JOIN _sym t ON t.klass = 'type' AND t.grp = fg.grp
                   AND t.qname = ltrim(r.receiver, '\\')
                   AND (t.file_id=r.file_id OR (t.is_module=0 AND fg.is_module=0))
       WHERE r.receiver IS NOT NULL
    )
    -- Its own file first, then its own namespace, then the only one there is.
    SELECT ref_id, CASE
        WHEN count(DISTINCT CASE WHEN local THEN sym END) = 1 THEN MIN(CASE WHEN local THEN sym END)
        WHEN count(DISTINCT CASE WHEN near THEN sym END) = 1 THEN MIN(CASE WHEN near THEN sym END)
        ELSE MIN(sym) END sym
      FROM candidates GROUP BY ref_id
    HAVING count(DISTINCT sym) = 1 OR count(DISTINCT CASE WHEN local THEN sym END) = 1
        OR count(DISTINCT CASE WHEN near THEN sym END) = 1
  `);
  raw.exec('CREATE UNIQUE INDEX _static_candidates_ref ON _static_candidates(ref_id)');
}

function buildStaticReceivers(raw: Raw): void {
  // Declaration names and module reachability stay fixed during inference.
  // Only binding shadowing and the unresolved worklist change between rounds.
  raw.exec('DROP TABLE IF EXISTS _recvtype');
  raw.exec(`
    CREATE TEMP TABLE _recvtype AS
    SELECT c.ref_id, c.sym FROM _static_candidates c CROSS JOIN refs r ON r.id=c.ref_id
    WHERE r.resolved_symbol IS NULL
      AND r.id NOT IN (SELECT ref_id FROM _recv)
      AND json_extract(r.meta, '$.external') IS NULL
  `);
  raw.exec(`CREATE UNIQUE INDEX _recvtype_ref ON _recvtype(ref_id)`);
}

function resolveStaticReceivers(raw: Raw): void {
  buildStaticReceivers(raw);

  applyPass(
    raw,
    `
    SELECT v.ref_id AS ref_id, MIN(s.id) AS sym
      FROM _recvtype v
      JOIN refs r     ON r.id = v.ref_id AND r.resolved_symbol IS NULL
      JOIN scopes csc ON csc.symbol_id = v.sym
      JOIN _sym s     ON s.scope_id = csc.id AND s.name = r.name AND ${KIND_FITS}
     GROUP BY v.ref_id
  `,
    0.87,
  );

  applyPass(
    raw,
    `
    SELECT v.ref_id AS ref_id, s.id AS sym, MIN(a.rank + ${NO_CODE}) AS d
      FROM _recvtype v
      JOIN refs r       ON r.id = v.ref_id AND r.resolved_symbol IS NULL
      JOIN _ancestors a ON a.child = v.sym
      JOIN scopes asc   ON asc.symbol_id = a.ancestor
      JOIN _sym s       ON s.scope_id = asc.id AND s.name = r.name AND ${KIND_FITS}
     GROUP BY v.ref_id
  `,
    0.86,
  );
}

/**
 * A receiver that is itself a call.
 *
 * `$s0->addInt(1 << 20)->shiftRight(21)` -- the receiver of `shiftRight` is not a
 * variable at all, so no binding could ever describe it, and the ladder saw a
 * bare `shiftRight` that two classes in sodium_compat declare. What the inner
 * call returns is the answer, and the inner call is a reference of its own with
 * its own resolution.
 *
 * The pack records where that inner reference is; this joins the two once it has
 * an answer, which is why both live inside the fixpoint loop. A fluent chain
 * resolves one link per round.
 */
/** These source facts stay fixed while targets evolve through inference. */
function buildCallShapes(raw: Raw): void {
  raw.exec('DROP TABLE IF EXISTS _call_shape');
  raw.exec(`CREATE TEMP TABLE _call_shape AS
    SELECT r.id ref_id, r.scope_id, json_extract(r.meta,'$.assigns') assigns,
      json_extract(r.meta,'$.receiverRefOff') receiver_off
    FROM refs r JOIN _target_files t ON t.file_id=r.file_id
    WHERE json_extract(r.meta,'$.assigns') IS NOT NULL
      OR json_extract(r.meta,'$.receiverRefOff') IS NOT NULL`);
  raw.exec('CREATE UNIQUE INDEX _call_shape_ref ON _call_shape(ref_id)');
}

function resolveChainedReceivers(raw: Raw): void {
  // A construction hands on the class itself, a call what it returns.
  const HANDED_ON = `CASE WHEN k.kind = 'class' THEN k.id ELSE rt.type_sym END`;

  // `$this->a()->b()->c()` settles one call per pass.
  const settled = () =>
    count(
      raw,
      `SELECT count(*) c FROM _call_shape c JOIN refs r ON r.id = c.ref_id WHERE r.resolved_symbol IS NOT NULL`,
    );
  for (
    let hop = 0, before = -1, now = settled();
    hop < MAX_CHAIN_DEPTH && now !== before;
    hop++, before = now, now = settled()
  ) {
    applyPass(
      raw,
      `
      SELECT o.id AS ref_id, MIN(s.id) AS sym
        FROM _call_shape c
        CROSS JOIN refs o ON o.id=c.ref_id
        CROSS JOIN refs i ON i.file_id=o.file_id AND i.off=c.receiver_off
        JOIN symbols k   ON k.id = i.resolved_symbol AND i.confidence >= 0.45
        LEFT JOIN _rettype rt ON rt.sym = k.id
        CROSS JOIN scopes csc  ON csc.symbol_id = ${HANDED_ON}
        CROSS JOIN _sym s      ON s.scope_id = csc.id AND s.name = o.name AND (s.lang <> 'php' OR s.klass = 'method')
       WHERE o.resolved_symbol IS NULL
         AND c.receiver_off IS NOT NULL
       GROUP BY o.id
    `,
      0.89,
    );

    applyPass(
      raw,
      `
      SELECT o.id AS ref_id, s.id AS sym, MIN(a.rank + ${NO_CODE}) AS d
        FROM _call_shape c
        CROSS JOIN refs o ON o.id=c.ref_id
        CROSS JOIN refs i ON i.file_id=o.file_id AND i.off=c.receiver_off
        JOIN symbols k    ON k.id = i.resolved_symbol AND i.confidence >= 0.45
        LEFT JOIN _rettype rt ON rt.sym = k.id
        CROSS JOIN _ancestors a ON a.child = ${HANDED_ON}
        CROSS JOIN scopes asc   ON asc.symbol_id = a.ancestor
        CROSS JOIN _sym s       ON s.scope_id = asc.id AND s.name = o.name AND (s.lang <> 'php' OR s.klass = 'method')
       WHERE o.resolved_symbol IS NULL
         AND c.receiver_off IS NOT NULL
       GROUP BY o.id
    `,
      0.89,
    );
  }
}

/**
 * The type a local gets from the call it was assigned.
 *
 * `$carry10 = $s10->shiftRight(21)` says exactly what `$carry10` is, in a way no
 * annotation in the file does: whatever `shiftRight` returns. sodium_compat is
 * PHP 5 code and declares no return types at all, so the answer lives in the
 * `@return` docblock -- which the PHP pack now emits as an ordinary return-type
 * reference, resolved by the same ladder as everything else.
 *
 * The pack records which local each call's result flows into; this joins that to
 * what the call resolved to. Only a declaration counts as the answer -- one
 * return type per function, agreed by everything the function says about itself,
 * and one type per local. Two calls assigning different types to one name leave
 * it untyped, the same rule a `new` gets.
 *
 * Returns how many bindings it typed, which is what stops the loop.
 */
/**
 * What each function returns, from its own declaration.
 *
 * A resolved return-type reference, which is either a declared return type or --
 * for code older than those, which is most of WordPress -- an `@return` docblock
 * the pack emits as an ordinary reference. One type per function, agreed by
 * everything the function says about itself.
 *
 * A relink also sees the answers earlier runs left in files it does not
 * revisit. `weakest` leaves out those a fresh index would not have yet, above
 * all the ambiguous rung's guesses, so both reach the same graph.
 */
function buildReturnTypes(raw: Raw, weakest: number): void {
  raw.exec(`DROP TABLE IF EXISTS _rettype`);
  raw.exec(`
    CREATE TEMP TABLE _rettype AS
    SELECT o.symbol_id AS sym, MIN(t.id) AS type_sym, MIN(t.qname) AS type_qname
      FROM refs r
      JOIN _scope_owner o ON o.scope_id = r.scope_id
      JOIN _sym t        ON t.id = r.resolved_symbol AND t.klass = 'type' AND t.respelled = 0
     WHERE r.role = 'return-type' AND r.confidence >= ${weakest}
     GROUP BY o.symbol_id
    HAVING count(DISTINCT r.resolved_symbol) = 1
    UNION ALL
    SELECT m.id, k.id, k.qname FROM symbols m JOIN scopes sc ON sc.id = m.scope_id JOIN symbols k ON k.id = sc.symbol_id
     WHERE json_extract(m.meta, '$.returnsSelf') = 1
  `);
  raw.exec(`CREATE UNIQUE INDEX _rettype_sym ON _rettype(sym)`);
}

function propagateReturnTypes(raw: Raw): number {
  raw.exec(`DROP TABLE IF EXISTS _flow`);
  raw.exec(`
    CREATE TEMP TABLE _flow AS
    SELECT c.scope_id AS scope_id,
           c.assigns AS local_name,
           MIN(rt.type_sym) AS type_sym,
           MIN(rt.type_qname) AS type_qname
      FROM _call_shape c
      CROSS JOIN refs r ON r.id=c.ref_id
      CROSS JOIN _rettype rt ON rt.sym=r.resolved_symbol
     WHERE c.assigns IS NOT NULL AND c.scope_id IS NOT NULL
     GROUP BY c.scope_id, c.assigns
    HAVING count(DISTINCT rt.type_sym) = 1
  `);
  raw.exec(`CREATE UNIQUE INDEX _flow_key ON _flow(scope_id, local_name)`);

  // Written into a temp table, and only where nothing states a type already: an
  // annotation, a `new` or a catch clause is written down at the site and beats
  // an inference.
  raw.exec(`
    INSERT OR REPLACE INTO _inferred (scope_id, local_name, target_qname, target_symbol)
    SELECT f.scope_id, f.local_name, f.type_qname, f.type_sym
      FROM _flow f
     WHERE NOT EXISTS (
       SELECT 1 FROM bindings b
        WHERE b.scope_id = f.scope_id AND b.local_name = f.local_name
          AND b.target_qname IS NOT NULL
     )
       AND NOT EXISTS (
       SELECT 1 FROM _inferred i
        WHERE i.scope_id = f.scope_id AND i.local_name = f.local_name
          AND i.target_qname = f.type_qname
     )
  `);
  return raw.query<{ c: number }, []>(`SELECT changes() c`).get()?.c ?? 0;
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

function resolveByName(raw: Raw, progress: (phase: string) => void): void {
  buildWorklist(raw);
  buildArity(raw);

  const passes = [
    { label: 'same file', confidence: 0.8, where: `s.file_id = w.file_id AND s.klass = w.klass` },
    { label: 'same file (any kind)', confidence: 0.7, where: `s.file_id = w.file_id` },
    {
      label: 'global unique',
      confidence: 0.6,
      where: `s.klass = w.klass AND s.is_module=0 AND w.is_module=0`,
    },
    { label: 'global unique (any kind)', confidence: 0.45, where: `1 = 1` },
  ] as const;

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
  const kindSanity = `
    -- On an unknown object, a method spelled the same way is the better match.
    NOT (s.respelled = 1 AND s.klass = 'method') AND
    NOT (w.klass = 'method'   AND s.klass = 'function')
    AND NOT (w.klass = 'function' AND s.klass = 'method')
    AND NOT (s.lang = 'php' AND w.klass <> s.klass)
    AND NOT (w.klass = 'method'   AND s.id IN (SELECT id FROM symbols WHERE kind = 'variable'))
    AND (w.member IS NULL OR lower(substr('\\' || s.qname, -length(w.member))) = lower(w.member))
    AND ${IN_REACH}`;

  for (const pass of passes) {
    progress(pass.label);
    applyPass(
      raw,
      `
      SELECT w.ref_id AS ref_id, MIN(s.id) AS sym
        FROM _want w
        JOIN _sym s ON s.name = w.name AND s.grp = w.grp AND (${pass.where})
       WHERE ${kindSanity}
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
       WHERE ${kindSanity} AND ${ARITY_OK}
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
 * A method found by name alone, in a plugin this one never mentions.
 *
 * `$response->get_error_message()` in one plugin reached the only
 * `get_error_message` in the repository, which belonged to another plugin. An
 * add-on does call methods of the plugin it extends, and it names that plugin's
 * classes or functions somewhere too. Without such a mention the guess is dropped.
 *
 * Returns which packages mention which, for noticing that an update changed it.
 */
function dropUnrelatedGuesses(raw: Raw, platforms: readonly PlatformDeclarations[] | undefined): string {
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
function buildExternalModules(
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

type SpecifierResolver = (module: string, from: string) => string | null;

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
function specifierResolver(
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
function followReexports(raw: Raw, locate: SpecifierResolver): void {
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
function markExternal(raw: Raw): number {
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

/**
 * Member references whose receiver has a type, where the type did not answer.
 *
 * Two rungs above this one already tried the receiver's type: its own class,
 * then its ancestors. If neither had the member, every rung below is strictly
 * worse than silence, because they all match on a bare name and the one thing
 * we know for certain is which type the receiver is. Falling through let
 * `catch (Exception $e) { $e->getMessage() }` reach
 * `AiClient\Results\DTO\Candidate::getMessage` -- an unrelated class in a
 * bundled dependency, picked because it was the only `getMessage` in the
 * repository. Twice, on WordPress core.
 *
 * Not knowing the type and knowing it are different situations, and this is the
 * distinction the earlier attempt got wrong. Refusing the name rungs for *every*
 * receiver was measured and rejected: it cost seven correct answers to remove
 * two wrong ones, because `$phpmailer->addCC()` and `$wpdb->tables()` have no
 * binding at all, and the name rungs are exactly what resolves them. A receiver
 * with no type is left alone here. Only a receiver whose type was stated, and
 * did not contain the member, is taken off the ladder.
 *
 * The type is recorded as the external module, which is the honest answer to
 * "where does this go": into `Exception`, whose members this index does not
 * hold -- PHPMailer's own Exception class is indexed, but the `getMessage` it
 * inherits from PHP's belongs to the runtime.
 */
function markTypedReceiverMisses(raw: Raw): number {
  raw.exec(`DROP TABLE IF EXISTS _recv_typed`);
  raw.exec(`
    CREATE TEMP TABLE _recv_typed AS
    SELECT r.id AS ref_id, v.target_qname AS type_name
      FROM refs r
      JOIN _recv v ON v.ref_id = r.id
     WHERE r.resolved_symbol IS NULL
       AND r.receiver IS NOT NULL
       AND v.target_qname IS NOT NULL
       AND json_extract(r.meta, '$.external') IS NULL
       AND r.file_id IN (SELECT file_id FROM _target_files)
       -- Unless a class that DESCENDS from the receiver's type declares it.
       -- $this->_exec() inside WordPress's abstract ftp_base is implemented
       -- by ftp_sockets and ftp_pure, in sibling files of the same repository:
       -- the target is polymorphic, not absent, and calling that a dependency
       -- would be a false claim about where the code lives. Sixty-three sites
       -- on WordPress core, the largest group this pass touches. The ambiguous
       -- rung records the implementations as a candidate list, which is the
       -- honest answer to a call that genuinely has several.
       -- A call on the parent class never reaches a descendant.
       AND (v.kind = 'parent' OR NOT EXISTS (
         SELECT 1
           FROM _sym t
           JOIN _ancestors a ON a.ancestor = t.id
           JOIN scopes msc   ON msc.symbol_id = a.child
           JOIN _sym m       ON m.scope_id = msc.id AND m.name = r.name
          WHERE t.klass = 'type'
            AND (t.id = v.target_symbol OR t.qname = v.target_qname OR t.name = v.target_qname)
       ))
     GROUP BY r.id
  `);
  raw.exec(`CREATE UNIQUE INDEX _recv_typed_ref ON _recv_typed(ref_id)`);
  raw.exec(`
    UPDATE refs SET meta = json_set(meta, '$.external',
      (SELECT type_name FROM _recv_typed WHERE ref_id = refs.id))
     WHERE id IN (SELECT ref_id FROM _recv_typed)
  `);
  return count(raw, `SELECT count(*) c FROM _recv_typed`);
}

/**
 * A call on the runtime, or on a library every repository has.
 *
 * `Math.round( x * sizer )` in image-edit.js was reaching a `round : function`
 * written in an object literal 34 lines below it, because that was the only
 * `round` in the file and the same-file rung asks nothing else. `Math` is not in
 * the index and never will be, and the packs already say so: this is the same
 * vocabulary the blind-spot tiers are built from, used one step earlier to stop
 * a guess instead of to explain one afterwards.
 *
 * The *root* of the receiver decides it, so `$( root ).find()` and
 * `window.mejs.players[p].pause()` are recognised as `$` and `window` rather
 * than compared whole.
 *
 * A receiver with a stated type is left alone: JS_GLOBALS lists conventional
 * local names like `e` and `res`, and a repository that declares a class and
 * types a parameter with it has said something the vocabulary has not.
 */
function markRuntimeReceivers(
  raw: Raw,
  globals: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): number {
  if (!globals || globals.size === 0) return 0;

  raw.exec(`DROP TABLE IF EXISTS _global`);
  raw.exec(`CREATE TEMP TABLE _global (lang TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (lang, name))`);
  const insert = raw.prepare(`INSERT OR IGNORE INTO _global (lang, name) VALUES (?, ?)`);
  for (const [lang, names] of globals) for (const name of names) insert.run(lang, name);

  raw.exec(`DROP TABLE IF EXISTS _runtime`);
  raw.exec(`
    CREATE TEMP TABLE _runtime AS
    SELECT r.id AS ref_id, g.name AS global
      FROM refs r
      JOIN files f ON f.id = r.file_id
      JOIN _global g ON g.lang = f.lang
                    AND g.name = CASE
                      WHEN instr(r.receiver, '.') > 0 THEN substr(r.receiver, 1, instr(r.receiver, '.') - 1)
                      WHEN instr(r.receiver, '(') > 0 THEN substr(r.receiver, 1, instr(r.receiver, '(') - 1)
                      WHEN instr(r.receiver, '[') > 0 THEN substr(r.receiver, 1, instr(r.receiver, '[') - 1)
                      ELSE r.receiver
                    END
     WHERE r.resolved_symbol IS NULL
       AND r.receiver IS NOT NULL
       AND r.file_id IN (SELECT file_id FROM _target_files)
       AND json_extract(r.meta, '$.external') IS NULL
       AND r.id NOT IN (SELECT ref_id FROM _recv WHERE target_qname IS NOT NULL)
  `);
  raw.exec(`CREATE UNIQUE INDEX _runtime_ref ON _runtime(ref_id)`);
  raw.exec(`
    UPDATE refs SET meta = json_set(meta, '$.runtime',
      (SELECT global FROM _runtime WHERE ref_id = refs.id))
     WHERE id IN (SELECT ref_id FROM _runtime)
  `);
  return count(raw, `SELECT count(*) c FROM _runtime`);
}

/**
 * A call on a global that nothing in the repository assigns.
 *
 * `global $db; $db->prepare()` inside a class that declares its own `prepare`
 * was reaching that method on the same-file rung at 0.80: proximity is the
 * whole of that rung's evidence, and a global is by definition not something
 * the surrounding file defines. The global-unique rung is no better -- the one
 * `prepare` in the repository is a coincidence, not a statement about what the
 * runtime put in `$db`. Such a global is set up outside the code indexed here,
 * which is the runtime tier, so it is recorded there and left unresolved.
 *
 * A global the repository types -- a function that declares it global and
 * assigns a `new`, or a typed top-level assignment (see typeGlobals) -- never
 * reaches this pass: its receiver row carries the type, and the typed rungs
 * have already answered or declined it. A global the repository assigns
 * without a type it can read (`Plug::instance()`, `$this`, two classes that
 * disagree) is the repository's own object, so it keeps the name rungs as
 * before; only a global nothing here writes is taken off the ladder.
 *
 * Narrower than "every untyped receiver" on purpose. An untyped parameter or
 * local still takes the name rungs: refusing those for every receiver was
 * measured and rejected (see markTypedReceiverMisses). A global differs because
 * the scope it is read in is no evidence of what it holds.
 */
function markUntypedGlobalReceivers(raw: Raw): number {
  raw.exec(`DROP TABLE IF EXISTS _untyped_global`);
  raw.exec(`
    CREATE TEMP TABLE _untyped_global AS
    SELECT r.id AS ref_id, v.name AS global
      FROM refs r
      JOIN _recv v     ON v.ref_id = r.id
      JOIN _filegrp fg ON fg.file_id = r.file_id
     WHERE r.resolved_symbol IS NULL
       AND r.receiver IS NOT NULL
       AND r.file_id IN (SELECT file_id FROM _target_files)
       AND v.kind = 'global' AND v.target_qname IS NULL
       AND json_extract(r.meta, '$.external') IS NULL
       AND json_extract(r.meta, '$.runtime') IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM _globaltype g
          WHERE g.name = v.name AND g.grp = fg.grp
            AND g.home IS (CASE WHEN fg.is_module = 1 THEN fg.file_id END)
       )
  `);
  raw.exec(`
    UPDATE refs SET meta = json_set(meta, '$.runtime',
      (SELECT global FROM _untyped_global WHERE ref_id = refs.id))
     WHERE id IN (SELECT ref_id FROM _untyped_global)
  `);
  return count(raw, `SELECT count(*) c FROM _untyped_global`);
}

/**
 * References to a name nothing in the index declares.
 *
 * There is a real difference between "no file here declares `speak`" and "seven
 * files declare `get` and we could not tell which one you meant". The first is
 * a library boundary the index was never asked to cross; the second is the
 * resolver falling short. Lumped together they were 11,166 unknowns on
 * WordPress core, and quoting that as the size of the gap overstates it by
 * roughly three times.
 *
 * Declared-ness is checked within the reference's interop group, so a name that
 * exists only in another language does not count as declared here -- the same
 * rule the resolution passes use.
 */
function markUndeclared(raw: Raw): void {
  raw.exec(`
    UPDATE refs SET meta = json_set(meta, '$.undeclared', json('true'))
     WHERE resolved_symbol IS NULL
       AND file_id IN (SELECT file_id FROM _target_files)
       AND json_extract(meta, '$.external') IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM _sym s
           JOIN _filegrp fg ON fg.file_id = refs.file_id
          WHERE s.name = refs.name AND s.grp = fg.grp
       )
  `);
}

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
function activePlatforms(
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
function buildPlatformNames(raw: Raw): void {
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
function markPlatform(raw: Raw): number {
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
function buildPlatformEdges(raw: Raw): void {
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

/**
 * Ambiguous names.
 *
 * Rather than dropping these and resolving only names that are globally unique,
 * the best candidate of the right kind is recorded at low confidence and
 * the full candidate list kept in meta, so the information survives without
 * inflating the graph with one edge per candidate, which would cost an agent
 * far more tokens than the extra recall is worth.
 */
function recordAmbiguous(raw: Raw, builtins: ReadonlyMap<string, ReadonlySet<string>> | undefined): number {
  // A name the language defines is not resolved by guessing between several
  // local declarations. `substr($s, 0, 3)` is PHP's substr, and the candidate
  // rung was answering it with `ParagonIE_Sodium_Core_Util::substr` -- 2,340
  // times on WordPress core, the single largest group in this tier, alongside
  // `count`, `strlen`, `file_exists`, `header`, `parse_url` and `fread`. Only
  // the candidate rung is refused: a bare call is still resolved confidently to
  // a repository declaration when there is exactly one, which is what a real
  // polyfill of a builtin looks like.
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

/**
 * Collapse resolved references into edges.
 *
 * Repeat calls become one row carrying every call site, so "who calls X" is
 * answerable with exact coordinates and without opening a file -- the single
 * biggest token saving available to an agent.
 */
function buildEdges(raw: Raw): void {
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
function buildInitializerEdges(raw: Raw): void {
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
function buildOverrideEdges(raw: Raw): void {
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
function buildLateBoundListEdges(raw: Raw): void {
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
function buildDeps(raw: Raw): void {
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

function confidenceHistogram(raw: Raw): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of raw
    .query<{ bucket: string; c: number }, []>(
      `SELECT CAST(confidence AS TEXT) bucket, count(*) c FROM refs
        WHERE file_id IN (SELECT file_id FROM _target_files) AND resolved_symbol IS NOT NULL
        GROUP BY confidence ORDER BY confidence DESC`,
    )
    .all()) {
    out[row.bucket] = row.c;
  }
  return out;
}

function dropTemp(raw: Raw): void {
  const tables = [
    '_chain',
    '_sc',
    '_scope_owner',
    '_sym',
    '_want',
    '_cand',
    '_ambiguous',
    '_parent',
    '_ancestors',
    '_langgroup',
    '_module_name',
    '_filegrp',
    '_filens',
    '_extmod',
    '_target_files',
    '_recv',
    '_family',
    '_returned',
    '_recv_typed',
    '_untyped_global',
    '_recvtype',
    '_arity',
    '_global',
    '_runtime',
    '_reexport',
    '_globaltype',
    '_package',
    '_related',
    '_shared',
    '_rettype',
    '_flow',
    '_modfile',
    '_inferred',
    '_bind',
    '_builtin',
    '_changed_names',
    '_spelling',
    '_lookup_files',
    '_call_shape',
    '_static_candidates',
    '_receiver_chain',
    '_platform',
    '_platform_ref',
    '_platform_name',
    '_built',
    '_init',
    '_init_cand',
    '_late_list',
  ];
  for (const table of tables) raw.exec(`DROP TABLE IF EXISTS ${table}`);
}

function count(raw: Raw, sql: string): number {
  return raw.query<{ c: number }, []>(sql).get()?.c ?? 0;
}
