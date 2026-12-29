import type { GraphDb } from '@saguri/core';
import { type Raw, count } from './sql.ts';
import { scopeToFiles, buildScopeTables, buildLanguageGroups, buildSymbolTable } from './scope.ts';
import {
  resolveImportedFiles,
  resolveModuleMembers,
  buildExternalModules,
  specifierResolver,
  type SpecifierResolver,
  followReexports,
  markExternal,
} from './imports.ts';
import { typeGlobals, resolveBindings, buildReceivers } from './bindings.ts';
import { type PlatformDeclarations, activePlatforms, markPlatform, buildPlatformEdges } from './platform.ts';
import {
  resolveNamespaceObjects,
  resolveQualified,
  resolveViaBindings,
  resolveInScope,
  resolveReturnedNames,
  resolveByName,
  recordAmbiguous,
} from './names.ts';
import { dropUnrelatedGuesses } from './packages.ts';
import { inferTypes, buildStaticCandidates, buildCallShapes } from './types.ts';
import {
  markTypedReceiverMisses,
  markRuntimeReceivers,
  markUntypedGlobalReceivers,
  markUndeclared,
} from './misses.ts';
import {
  RESOLVER_EDGE_TYPES,
  buildEdges,
  buildInitializerEdges,
  buildOverrideEdges,
  buildLateBoundListEdges,
  buildDeps,
} from './edges.ts';

export { OVERRIDE_DISPATCH_CONFIDENCE } from './edges.ts';
export { PLATFORM_EDGE, type PlatformDeclarations } from './platform.ts';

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

type Progress = (phase: string) => void;

/** The scopes, symbols, imports and bindings every rung looks things up in. */
function prepare(
  raw: Raw,
  options: ResolveOptions,
  platforms: readonly PlatformDeclarations[],
  progress: Progress,
): SpecifierResolver {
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

  return locate;
}

/**
 * Every rung of the ladder, in order, counting what each one sets aside.
 * Returns which packages mention which, as `dropUnrelatedGuesses` found them.
 */
function climb(
  raw: Raw,
  options: ResolveOptions,
  locate: SpecifierResolver,
  progress: Progress,
  report: ResolveReport,
): string {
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

  return related;
}

/** What was resolved, as edges and file dependencies. */
function connect(raw: Raw, progress: Progress): void {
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

    const locate = prepare(raw, options, platforms, progress);
    const related = climb(raw, options, locate, progress, report);
    relatedChanged = options.files !== undefined && db.getMeta('related_packages') !== related;
    db.setMeta('related_packages', related);
    connect(raw, progress);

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
