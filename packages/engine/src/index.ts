import { mkdirSync, writeFileSync, renameSync, existsSync, readFileSync } from 'node:fs';
import { join, matchesGlob } from 'node:path';
import type { GraphIndexOptions } from './types.ts';
import { updateFlows, clusterGraph } from '@saguri/flow';
import { GraphDb, publishCanonical, withoutLocalPaths } from '@saguri/core';
import { buildRegistry } from '@saguri/registry/packs';
import { index, discoverIndexInputs, effectiveProvenanceRules, provenanceSignature } from '@saguri/indexer';
import { acquireIndexLock } from '../../indexer/src/lock.ts';
import { resolve } from '@saguri/resolve';
import { status, confidenceSplit, unresolvedBreakdown, reindexSearch } from '@saguri/query';
import { ingestionStamp, unchangedIndex } from './preflight.ts';
import { hideTestRefs, pruneTestFacts } from './test-facts.ts';
import {
  observeGit,
  snapshotIdentity,
  validateSourceSha,
  verifyIndexedFiles,
  type SnapshotIdentity,
} from './identity.ts';

export async function indexGraph(root: string, options: GraphIndexOptions = {}) {
  const sourceSha = validateSourceSha(options.sourceSha);
  const release = acquireIndexLock(root);
  let db: GraphDb | null = null;
  const started = performance.now();
  const timings: Record<string, number> = {};
  let at = started;
  const phase = (name: string) => {
    const now = performance.now();
    timings[name] = (now - at) / 1000;
    at = now;
  };
  try {
    const registry = buildRegistry();
    const stamp = ingestionStamp(registry);
    const before = observeGit(root);
    const previousPath = join(root, '.saguri', 'status.json');
    const previous = existsSync(previousPath) ? JSON.parse(readFileSync(previousPath, 'utf8')) : null;
    if (
      !options.full &&
      !options.clustersOnly &&
      !options.skipResolve &&
      !options.skipPasses &&
      existsSync(join(root, '.saguri', 'graph.sqlite'))
    ) {
      db = GraphDb.open({ root, local: true, readonly: true });
      const report = unchangedIndex(
        db,
        registry,
        stamp,
        options.clusters !== false,
        options.canonical === true,
        options.provenanceRules,
      );
      phase('preflight');
      if (report) {
        const ownershipStable =
          db.getMeta('provenance_signature') === provenanceSignature(root, registry, options.provenanceRules);
        const identity = snapshotIdentity(db, {
          before,
          after: observeGit(root),
          verified: ownershipStable,
          indexedAt: status(db).indexedAt,
          pipelineStamp: stamp.pipeline,
          ...(sourceSha ? { sourceSha } : {}),
          ...(previous?.snapshot_identity ? { previous: previous.snapshot_identity } : {}),
        });
        const snapshot = writeStatus(db, root, registry, identity);
        phase('status');
        db.close();
        db = null;
        return {
          ...report,
          status: identity.snapshot_verified ? 'ok' : 'partial',
          resolution: null,
          unresolved: snapshot.unresolved,
          passes: [],
          flows: null,
          clusters: null,
          searchIndexed: 0,
          timings,
          verification: snapshot.verification,
          snapshot_identity: identity,
          diagnostics: snapshot.diagnostics,
          seconds: (performance.now() - started) / 1000,
        };
      }
      db.close();
      db = null;
    }
    db = GraphDb.open({ root, local: true });
    // 1.0.0 stored the absolute root; VACUUM also clears it from free pages.
    if (db.getMeta('root') !== null) {
      db.db.run("DELETE FROM meta WHERE key='root'");
      db.db.exec('VACUUM');
    }
    const pipelineChanged = db.getMeta('ingest_complete') !== stamp.pipeline;
    for (const kind of registry.edgeKinds()) {
      if (kind.control) db.db.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', [kind.id, kind.weight]);
      if (kind.role) db.db.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', [kind.id, kind.role]);
    }
    if (options.clustersOnly) {
      const clusters = clusterGraph(db);
      const stamp = db.getMeta('stamp');
      phase('clusters');
      writeStatus(db, root, registry);
      if (options.canonical) {
        db.setMeta('storage_format', 'canonical');
        publishCanonical(db);
      } else {
        db.setMeta('storage_format', 'mutable');
        db.close();
      }
      db = null;
      return {
        status: 'ok',
        mode: 'clusters-only',
        stamp,
        clusters,
        timings,
        seconds: (performance.now() - started) / 1000,
      };
    }
    db.setMeta('ingest_complete', '');
    db.setMeta('storage_format', 'mutable');
    const executionEdges =
      "SELECT src,dst,type,confidence,COALESCE(json_extract(meta,'$.priority'),10) priority FROM edges WHERE confidence>=0.5 AND (type IN('calls','constructs') OR type IN(SELECT kind FROM control_kinds))";
    db.db.exec(`CREATE TEMP TABLE _previous_execution AS ${executionEdges}`);
    db.db.exec('CREATE TEMP TABLE _previous_provenance AS SELECT id,provenance FROM files');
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
    const changed = report.changedPaths.length > 0;
    const needsResolve =
      changed ||
      report.inventoryChanged ||
      report.extractorsChanged ||
      pipelineChanged ||
      db.getMeta('resolved_at') === null;
    const mapChanged = registry
      .packs()
      .some((pack) =>
        pack.resolvers?.some((resolver) =>
          resolver.inputs?.some((pattern) => report.changedPaths.some((path) => matchesGlob(path, pattern))),
        ),
      );
    const scoped =
      !mapChanged &&
      report.unchanged > 0 &&
      !report.extractorsChanged &&
      !pipelineChanged &&
      !options.full &&
      report.auxiliary === 0;
    const resolution =
      !options.skipResolve && needsResolve
        ? resolve({
            db,
            interop: registry.languageInterop(),
            globals: registry.runtimeGlobals(),
            builtins: registry.languageVocabulary(),
            platforms: registry.platforms(),
            moduleMap: await registry.moduleMap(root),
            ...(scoped
              ? {
                  files: report.changedPaths,
                  ...(report.resolutionChanges ? { changes: report.resolutionChanges } : {}),
                }
              : {}),
          })
        : null;
    phase('resolve');
    const passes: { id: string; [key: string]: unknown }[] = [];
    if (!options.skipPasses && (needsResolve || report.auxiliary > 0)) {
      // Framework edges are derived; reset them before replay to prevent stale facts or inflated weights.
      const active = registry
        .packs()
        .map((pack) => ({
          pack,
          passes: (pack.passes ?? []).filter(
            (pass) =>
              !pass.inputs ||
              report.inventoryChanged ||
              pipelineChanged ||
              report.extractorsChanged ||
              report.unchanged === 0 ||
              report.changedPaths.some((path) => pass.inputs!.some((pattern) => matchesGlob(path, pattern))),
          ),
        }))
        .filter((item) => item.passes.length);
      await db.transactionAsync(async () => {
        db!.db.exec('DELETE FROM entry_points');
        for (const { pack } of active) {
          for (const kind of pack.edgeKinds ?? []) db!.db.run('DELETE FROM edges WHERE type=?', [kind.id]);
          if (pack.vocabulary)
            db!.db.run('DELETE FROM entities WHERE framework=?', [pack.vocabulary.framework]);
        }
        const restoreTestRefs = hideTestRefs(db!);
        try {
          for (const { pack, passes: activePasses } of active)
            for (const pass of activePasses) {
              const result = await (pass.run as (context: unknown) => any)({ db, root });
              passes.push({ id: pass.id, ...result });
              phase(pass.id);
            }
        } finally {
          restoreTestRefs();
        }
        db!.db.exec(
          "INSERT OR IGNORE INTO entry_points SELECT e.dst,'listener' FROM edges e WHERE e.type IN(SELECT kind FROM edge_roles WHERE role='dispatches') AND e.confidence>=0.5 AND EXISTS(SELECT 1 FROM symbols s WHERE s.id=e.dst)",
        );
        db!.db.exec(
          "INSERT OR IGNORE INTO entry_points SELECT s.id,'exported' FROM symbols s WHERE json_extract(s.meta,'$.exported')=1 AND s.kind IN('function','method')",
        );
        pruneTestFacts(db!);
      });
    }
    const executionChanges = (
      db.db
        .prepare(
          `SELECT src FROM (SELECT * FROM _previous_execution EXCEPT ${executionEdges}) UNION SELECT src FROM (${executionEdges} EXCEPT SELECT * FROM _previous_execution) UNION SELECT s.id src FROM symbols s JOIN files f ON f.id=s.file_id JOIN _previous_provenance p ON p.id=f.id WHERE f.provenance<>p.provenance`,
        )
        .all() as { src: string }[]
    ).map((row) => row.src);
    db.db.exec('DROP TABLE _previous_execution; DROP TABLE _previous_provenance');
    const flows = needsResolve
      ? updateFlows(db, scoped ? [] : undefined, scoped ? executionChanges : undefined)
      : null;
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
    const verifiedFiles = verifyIndexedFiles(db);
    const discovered = discoverIndexInputs(
      root,
      registry,
      effectiveProvenanceRules(root, registry, options.provenanceRules),
    );
    const indexedPaths = new Set(
      (db.db.prepare('SELECT path FROM files').all() as { path: string }[]).map((file) => file.path),
    );
    const present = new Set([...discovered.paths, ...discovered.auxiliary]);
    const sameInputs =
      present.size === indexedPaths.size && [...present].every((path) => indexedPaths.has(path));
    const ownershipStable =
      db.getMeta('provenance_signature') === provenanceSignature(root, registry, options.provenanceRules);
    const inventoryStable = db.getMeta('skipped_signature') === discovered.skippedSignature;
    const identity = snapshotIdentity(db, {
      before,
      after: observeGit(root),
      verified:
        verifiedFiles.verified &&
        sameInputs &&
        ownershipStable &&
        !discovered.truncated &&
        !report.failed.length &&
        !report.truncated,
      indexedAt: status(db).indexedAt,
      pipelineStamp: stamp.pipeline,
      ...(sourceSha ? { sourceSha } : {}),
      ...(previous?.snapshot_identity ? { previous: previous.snapshot_identity } : {}),
    });
    const replayed = new Set(passes.map((pass) => pass.id));
    const retainedDiagnostics = (Array.isArray(previous?.diagnostics) ? previous.diagnostics : []).filter(
      (diagnostic: { pass_id?: string }) => diagnostic.pass_id && !replayed.has(diagnostic.pass_id),
    );
    const diagnostics = withoutLocalPaths(
      [
        ...retainedDiagnostics,
        ...passes.flatMap((pass) =>
          Array.isArray(pass.notes) && pass.notes.length
            ? [
                {
                  pass_id: pass.id,
                  notes: pass.notes,
                  ...(Array.isArray(pass.diagnostics) ? { details: pass.diagnostics } : {}),
                },
              ]
            : [],
        ),
      ].sort((a, b) => a.pass_id.localeCompare(b.pass_id)),
      root,
    );
    const snapshot = writeStatus(db, root, registry, identity, {
      changed_during_index: verifiedFiles.changed,
      discovery_changed: !sameInputs,
      provenance_changed_during_index: !ownershipStable,
      inventory_changed_during_index: !inventoryStable,
      diagnostics,
    });
    if (
      !options.skipResolve &&
      !options.skipPasses &&
      !report.failed.length &&
      !report.truncated &&
      identity.snapshot_verified
    )
      db.setMeta('ingest_complete', stamp.pipeline);
    if (options.canonical) {
      db.setMeta('storage_format', 'canonical');
      publishCanonical(db);
      phase('canonical');
    } else {
      db.close();
      phase('publish');
    }
    db = null;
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
      timings,
      verification: snapshot.verification,
      snapshot_identity: identity,
      diagnostics,
      seconds: (performance.now() - started) / 1000,
    };
  } finally {
    db?.close();
    release();
  }
}
function writeStatus(
  db: GraphDb,
  root: string,
  registry: ReturnType<typeof buildRegistry>,
  identity?: SnapshotIdentity,
  extra: Record<string, unknown> = {},
) {
  const previous = join(root, '.saguri', 'status.json');
  const old = existsSync(previous) ? JSON.parse(readFileSync(previous, 'utf8')) : null;
  const snapshotIdentity = identity ?? old?.snapshot_identity ?? null;
  const indexedHead = identity ? identity.git_head : (old?.indexed_head ?? null);
  const snapshot = {
    ...status(db),
    skipped_by_rule: JSON.parse(db.getMeta('skipped_by_rule') ?? '{"files":0,"by_pattern":{}}'),
    indexed_head: indexedHead,
    source_sha: snapshotIdentity?.source_sha ?? null,
    clean: snapshotIdentity?.clean ?? null,
    snapshot_identity: snapshotIdentity,
    checked_at: Date.now(),
    references: confidenceSplit(db),
    unresolved: unresolvedBreakdown(db, registry.vocabularyByLanguage()),
    stamp: db.getMeta('stamp'),
    clusters_stale: db.getMeta('clusters_stale') === 'true',
    flows_truncated: db.getMeta('flows_truncated') === 'true',
    flows_truncation: JSON.parse(db.getMeta('flows_truncation') ?? 'null'),
    verification: JSON.parse(db.getMeta('verification') ?? '{}'),
    diagnostics: old?.diagnostics ?? [],
    freshness: 'snapshot at last index; use --verify to inspect disk changes',
    ...extra,
  };
  const directory = join(root, '.saguri');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'status.json');
  // Stored relative: `sgr status` fills in the project root it was asked about.
  const stored = {
    ...snapshot,
    root: '.',
    snapshot_identity: snapshotIdentity && { ...snapshotIdentity, repo_root: '.' },
  };
  writeFileSync(`${path}.tmp`, JSON.stringify(stored));
  renameSync(`${path}.tmp`, path);
  return snapshot;
}

export type { GraphIndexOptions } from './types.ts';
