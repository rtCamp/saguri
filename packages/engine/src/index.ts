import { existsSync } from 'node:fs';
import { join, matchesGlob } from 'node:path';
import type { GraphIndexOptions } from './types.ts';
import { updateFlows, clusterGraph } from '@saguri/flow';
import { GraphDb, publishCanonical } from '@saguri/core';
import type { Registry } from '@saguri/registry';
import { buildRegistry } from '@saguri/registry/packs';
import {
  index,
  discoverIndexInputs,
  effectiveProvenanceRules,
  provenanceSignature,
  type IndexReport,
} from '@saguri/indexer';
import { acquireIndexLock } from '../../indexer/src/lock.ts';
import { resolve } from '@saguri/resolve';
import { status, reindexSearch } from '@saguri/query';
import { ingestionStamp, unchangedIndex } from './preflight.ts';
import { type PassRun, runPasses } from './passes.ts';
import { collectDiagnostics, readStatusFile, writeStatus } from './status-file.ts';
import { observeGit, snapshotIdentity, validateSourceSha, verifyIndexedFiles } from './identity.ts';

/** What one `sgr index` knows before it touches the graph. */
interface Run {
  root: string;
  options: GraphIndexOptions;
  registry: Registry;
  stamp: ReturnType<typeof ingestionStamp>;
  /** Git as it was before indexing, to notice a checkout during the run. */
  before: ReturnType<typeof observeGit>;
  sourceSha: ReturnType<typeof validateSourceSha>;
  /** The status file of the run before this one. */
  previous: any;
  timings: Record<string, number>;
  /** Records the time since the last phase under this name. */
  phase: (name: string) => void;
  seconds: () => number;
}

export async function indexGraph(root: string, options: GraphIndexOptions = {}) {
  const sourceSha = validateSourceSha(options.sourceSha);
  const release = acquireIndexLock(root);
  try {
    const run = startRun(root, options, sourceSha);
    const current = reportUnchanged(run);
    if (current) return current;
    const db = openForWriting(run);
    let published = false;
    const publish = () => {
      db.setMeta('storage_format', options.canonical ? 'canonical' : 'mutable');
      if (options.canonical) publishCanonical(db);
      else db.close();
      published = true;
    };
    try {
      return options.clustersOnly ? updateClusters(run, db, publish) : await updateGraph(run, db, publish);
    } finally {
      if (!published) db.close();
    }
  } finally {
    release();
  }
}

function startRun(root: string, options: GraphIndexOptions, sourceSha: Run['sourceSha']): Run {
  const started = performance.now();
  const timings: Record<string, number> = {};
  let at = started;
  const registry = buildRegistry();
  return {
    root,
    options,
    registry,
    stamp: ingestionStamp(registry),
    before: observeGit(root),
    sourceSha,
    previous: readStatusFile(root),
    timings,
    phase: (name) => {
      const now = performance.now();
      timings[name] = (now - at) / 1000;
      at = now;
    },
    seconds: () => (performance.now() - started) / 1000,
  };
}

/** The report for a repository where nothing changed, or null when there is work to do. */
function reportUnchanged(run: Run) {
  const { root, options, registry, stamp } = run;
  if (options.full || options.clustersOnly || options.skipResolve || options.skipPasses) return null;
  if (!existsSync(join(root, '.saguri', 'graph.sqlite'))) return null;
  const db = GraphDb.open({ root, local: true, readonly: true });
  try {
    const report = unchangedIndex(
      db,
      registry,
      stamp,
      options.clusters !== false,
      options.canonical === true,
      options.provenanceRules,
    );
    run.phase('preflight');
    if (!report) return null;
    const identity = identify(run, db, ownershipStable(run, db));
    const snapshot = writeStatus(db, root, registry, identity);
    run.phase('status');
    return {
      ...report,
      status: identity.snapshot_verified ? 'ok' : 'partial',
      resolution: null,
      unresolved: snapshot.unresolved,
      passes: [],
      flows: null,
      clusters: null,
      searchIndexed: 0,
      timings: run.timings,
      verification: snapshot.verification,
      snapshot_identity: identity,
      diagnostics: snapshot.diagnostics,
      seconds: run.seconds(),
    };
  } finally {
    db.close();
  }
}

function openForWriting({ root, registry }: Run): GraphDb {
  const db = GraphDb.open({ root, local: true });
  try {
    // 1.0.0 stored the absolute root; VACUUM also clears it from free pages.
    if (db.getMeta('root') !== null) {
      db.db.run("DELETE FROM meta WHERE key='root'");
      db.db.exec('VACUUM');
    }
    for (const kind of registry.edgeKinds()) {
      if (kind.control) db.db.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', [kind.id, kind.weight]);
      if (kind.role) db.db.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', [kind.id, kind.role]);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function updateClusters(run: Run, db: GraphDb, publish: () => void) {
  const clusters = clusterGraph(db);
  const stamp = db.getMeta('stamp');
  run.phase('clusters');
  writeStatus(db, run.root, run.registry);
  publish();
  return {
    status: 'ok',
    mode: 'clusters-only',
    stamp,
    clusters,
    timings: run.timings,
    seconds: run.seconds(),
  };
}

async function updateGraph(run: Run, db: GraphDb, publish: () => void) {
  const { root, options, registry, stamp, phase } = run;
  const pipelineChanged = db.getMeta('ingest_complete') !== stamp.pipeline;
  db.setMeta('ingest_complete', '');
  db.setMeta('storage_format', 'mutable');
  const executionChanges = watchExecution(db);
  const report = await index({
    root,
    db,
    registry,
    extractionStamp: stamp.extraction,
    full: options.full === true,
    parallel: options.parallel ?? true,
    ...(options.provenanceRules ? { provenanceRules: options.provenanceRules } : {}),
  });
  phase('discover_parse_write');

  const relinkAll = report.inventoryChanged || report.extractorsChanged || pipelineChanged;
  const needsResolve = relinkAll || report.changedPaths.length > 0 || db.getMeta('resolved_at') === null;
  const scoped = canScope(run, report, pipelineChanged);
  const resolution = !options.skipResolve && needsResolve ? await link(run, db, report, scoped) : null;
  phase('resolve');

  const passes: PassRun[] =
    !options.skipPasses && (needsResolve || report.auxiliary > 0)
      ? await runPasses({
          db,
          root,
          registry,
          changedPaths: relinkAll || report.unchanged === 0 ? null : report.changedPaths,
          onPass: phase,
        })
      : [];
  const changed = executionChanges();
  const flows = needsResolve ? updateFlows(db, scoped ? [] : undefined, scoped ? changed : undefined) : null;
  phase('flows');
  let clusters = null;
  if (options.clusters !== false && (needsResolve || db.getMeta('clusters_stale') === 'true')) {
    clusters = clusterGraph(db);
    phase('clusters');
  }
  const searchIndexed = needsResolve
    ? reindexSearch(db, scoped ? report.changedPaths : undefined, report.removedSymbols)
    : 0;
  phase('fts');
  if (!needsResolve) db.setMeta('resolved_at', db.getMeta('indexed_at') ?? '0');

  const { identity, snapshot, diagnostics } = recordSnapshot(run, db, report, passes);
  publish();
  phase(options.canonical ? 'canonical' : 'publish');
  const { resolutionChanges: _changes, removedSymbols: _removed, ...publicReport } = report;
  const publicResolution = resolution ? (({ paths: _paths, ...summary }) => summary)(resolution) : null;
  return {
    ...publicReport,
    status: report.failed.length || !identity.snapshot_verified ? 'partial' : 'ok',
    resolution: publicResolution,
    unresolved: snapshot.unresolved,
    passes,
    flows,
    clusters,
    searchIndexed,
    timings: run.timings,
    verification: snapshot.verification,
    snapshot_identity: identity,
    diagnostics,
    seconds: run.seconds(),
  };
}

/** Remembers the call edges and file ownership, and returns a function naming the symbols where they changed. */
function watchExecution(db: GraphDb): () => string[] {
  const executionEdges =
    "SELECT src,dst,type,confidence,COALESCE(json_extract(meta,'$.priority'),10) priority FROM edges WHERE confidence>=0.5 AND (type IN('calls','constructs') OR type IN(SELECT kind FROM control_kinds))";
  db.db.exec(`CREATE TEMP TABLE _previous_execution AS ${executionEdges}`);
  db.db.exec('CREATE TEMP TABLE _previous_provenance AS SELECT id,provenance FROM files');
  return () => {
    const rows = db.db
      .prepare(
        `SELECT src FROM (SELECT * FROM _previous_execution EXCEPT ${executionEdges}) UNION SELECT src FROM (${executionEdges} EXCEPT SELECT * FROM _previous_execution) UNION SELECT s.id src FROM symbols s JOIN files f ON f.id=s.file_id JOIN _previous_provenance p ON p.id=f.id WHERE f.provenance<>p.provenance`,
      )
      .all() as { src: string }[];
    db.db.exec('DROP TABLE _previous_execution; DROP TABLE _previous_provenance');
    return rows.map((row) => row.src);
  };
}

/** Whether linking only the changed files gives the same graph as linking all of them. */
function canScope({ options, registry }: Run, report: IndexReport, pipelineChanged: boolean): boolean {
  if (options.full || pipelineChanged || report.extractorsChanged) return false;
  if (report.unchanged === 0 || report.auxiliary > 0) return false;
  const mapInputs = registry
    .packs()
    .flatMap((pack) => pack.resolvers ?? [])
    .flatMap((resolver) => resolver.inputs ?? []);
  return !mapInputs.some((pattern) => report.changedPaths.some((path) => matchesGlob(path, pattern)));
}

async function link({ root, registry }: Run, db: GraphDb, report: IndexReport, scoped: boolean) {
  return resolve({
    db,
    interop: registry.languageInterop(),
    globals: registry.runtimeGlobals(),
    builtins: registry.languageVocabulary(),
    platforms: registry.platforms(),
    moduleMap: await registry.moduleMap(root),
    ...(scoped ? { files: report.changedPaths } : {}),
    ...(scoped && report.resolutionChanges ? { changes: report.resolutionChanges } : {}),
  });
}

const ownershipStable = ({ root, registry, options }: Run, db: GraphDb) =>
  db.getMeta('provenance_signature') === provenanceSignature(root, registry, options.provenanceRules);

function identify({ root, before, stamp, sourceSha, previous }: Run, db: GraphDb, verified: boolean) {
  return snapshotIdentity(db, {
    before,
    after: observeGit(root),
    verified,
    indexedAt: status(db).indexedAt,
    pipelineStamp: stamp.pipeline,
    ...(sourceSha ? { sourceSha } : {}),
    ...(previous?.snapshot_identity ? { previous: previous.snapshot_identity } : {}),
  });
}

/** Checks that the files on disk are still the ones indexed, and writes the status file. */
function recordSnapshot(run: Run, db: GraphDb, report: IndexReport, passes: readonly PassRun[]) {
  const { root, options, registry } = run;
  const files = verifyIndexedFiles(db);
  const rules = effectiveProvenanceRules(root, registry, options.provenanceRules);
  const discovered = discoverIndexInputs(root, registry, rules);
  const indexed = new Set(
    (db.db.prepare('SELECT path FROM files').all() as { path: string }[]).map((file) => file.path),
  );
  const present = new Set([...discovered.paths, ...discovered.auxiliary]);
  const sameInputs = present.size === indexed.size && [...present].every((path) => indexed.has(path));
  const sameOwnership = ownershipStable(run, db);
  const complete = !discovered.truncated && !report.failed.length && !report.truncated;
  const identity = identify(run, db, files.verified && sameInputs && sameOwnership && complete);
  const diagnostics = collectDiagnostics(root, run.previous, passes);
  const snapshot = writeStatus(db, root, registry, identity, {
    changed_during_index: files.changed,
    discovery_changed: !sameInputs,
    provenance_changed_during_index: !sameOwnership,
    inventory_changed_during_index: db.getMeta('skipped_signature') !== discovered.skippedSignature,
    diagnostics,
  });
  if (!options.skipResolve && !options.skipPasses && complete && identity.snapshot_verified)
    db.setMeta('ingest_complete', run.stamp.pipeline);
  return { identity, snapshot, diagnostics };
}

export type { GraphIndexOptions } from './types.ts';
