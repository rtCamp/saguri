import { matchesGlob } from 'node:path';
import type { GraphDb } from '@saguri/core';
import type { Pack, Registry } from '@saguri/registry';
import { hideTestRefs, pruneTestFacts } from './test-facts.ts';

export interface PassRun {
  id: string;
  [key: string]: unknown;
}
type Pass = NonNullable<Pack['passes']>[number];

interface PassesOptions {
  db: GraphDb;
  root: string;
  registry: Registry;
  /** Null when every pass has to run again; otherwise only those reading one of these files. */
  changedPaths: readonly string[] | null;
  onPass: (id: string) => void;
}

/**
 * Runs the framework passes.
 *
 * Framework edges are derived; reset them before replay to prevent stale facts or inflated weights.
 */
export async function runPasses({ db, root, registry, changedPaths, onPass }: PassesOptions) {
  const isStale = (pass: Pass) =>
    !pass.inputs ||
    !changedPaths ||
    changedPaths.some((path) => pass.inputs!.some((pattern) => matchesGlob(path, pattern)));
  const active = registry
    .packs()
    .map((pack) => ({ pack, passes: (pack.passes ?? []).filter(isStale) }))
    .filter((item) => item.passes.length);
  const runs: PassRun[] = [];
  await db.transactionAsync(async () => {
    db.db.exec('DELETE FROM entry_points');
    for (const { pack } of active) clearPack(db, pack);
    const restoreTestRefs = hideTestRefs(db);
    try {
      for (const pass of active.flatMap((item) => item.passes)) {
        const result = await (pass.run as (context: unknown) => any)({ db, root });
        runs.push({ id: pass.id, ...result });
        onPass(pass.id);
      }
    } finally {
      restoreTestRefs();
    }
    db.db.exec(
      "INSERT OR IGNORE INTO entry_points SELECT e.dst,'listener' FROM edges e WHERE e.type IN(SELECT kind FROM edge_roles WHERE role='dispatches') AND e.confidence>=0.5 AND EXISTS(SELECT 1 FROM symbols s WHERE s.id=e.dst)",
    );
    db.db.exec(
      "INSERT OR IGNORE INTO entry_points SELECT s.id,'exported' FROM symbols s WHERE json_extract(s.meta,'$.exported')=1 AND s.kind IN('function','method')",
    );
    pruneTestFacts(db);
  });
  return runs;
}

function clearPack(db: GraphDb, pack: Pack): void {
  for (const kind of pack.edgeKinds ?? []) db.db.run('DELETE FROM edges WHERE type=?', [kind.id]);
  if (pack.vocabulary) db.db.run('DELETE FROM entities WHERE framework=?', [pack.vocabulary.framework]);
}
