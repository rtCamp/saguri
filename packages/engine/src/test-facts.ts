import type { GraphDb } from '@saguri/core';

/**
 * Hide call sites in `test` files from framework passes while they run.
 *
 * Packs derive facts from call sites: a test that registers a fixture hook with a
 * production callback, enqueues a fixture script or declares a fixture route
 * produces facts whose endpoints are all production code, so pruning by endpoint
 * afterwards cannot find them. Taking the rows out of `refs` for the duration of
 * the passes keeps every pack, present and future, from seeing them. Resolution
 * has already run, so ordinary call edges from tests are unaffected. Returns the
 * function that puts the rows back, unchanged.
 */
export function hideTestRefs(db: GraphDb): () => void {
  const raw = db.db;
  raw.exec(`DROP TABLE IF EXISTS _hidden_test_refs;
    CREATE TEMP TABLE _hidden_test_refs AS SELECT * FROM refs WHERE file_id IN (SELECT id FROM files WHERE provenance='test');
    DELETE FROM refs WHERE id IN (SELECT id FROM _hidden_test_refs)`);
  return () => raw.exec('INSERT INTO refs SELECT * FROM _hidden_test_refs; DROP TABLE _hidden_test_refs');
}

/**
 * Keep test code out of framework facts.
 *
 * A test suite registers fixture hooks, reads fixture options and declares
 * fixture taxonomies; recorded as facts, those read as the product's own
 * behaviour and seed flows that start in a test. Call sites are hidden from the
 * passes ({@link hideTestRefs}); this runs after them for what packs derive
 * from symbols and files instead: framework edges (their
 * types are pack-namespaced, `framework:kind`) that touch a symbol in a `test`
 * file are dropped, then entities that only tests produced go with them. An
 * entity production code also touches survives with its production edges.
 *
 * Ordinary `calls` and `extends` edges from tests stay: "who calls this" may
 * still answer with a test, labelled by its provenance.
 *
 * A checked-in rule that classifies tests as `first_party` turns this off for
 * those files, which is how a caller asks for test facts.
 */
export function pruneTestFacts(db: GraphDb): { edges: number; entities: number; entryPoints: number } {
  const raw = db.db;
  raw.exec(`CREATE TEMP TABLE IF NOT EXISTS _test_symbols(id TEXT PRIMARY KEY); DELETE FROM _test_symbols;
    INSERT INTO _test_symbols SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.provenance='test'`);
  // Drive from the test symbols through the edge indexes: two IN lists over
  // test symbols and entities make SQLite probe their cross product.
  raw.exec(`CREATE TEMP TABLE IF NOT EXISTS _test_candidates(id TEXT PRIMARY KEY); DELETE FROM _test_candidates;
    INSERT OR IGNORE INTO _test_candidates SELECT e.dst FROM _test_symbols t CROSS JOIN edges e ON e.src=t.id
      WHERE e.type LIKE '%:%' AND EXISTS (SELECT 1 FROM entities en WHERE en.id=e.dst);
    INSERT OR IGNORE INTO _test_candidates SELECT e.src FROM _test_symbols t CROSS JOIN edges e ON e.dst=t.id
      WHERE e.type LIKE '%:%' AND EXISTS (SELECT 1 FROM entities en WHERE en.id=e.src);
    INSERT OR IGNORE INTO _test_candidates SELECT en.id FROM entities en WHERE en.defined_by IN (SELECT id FROM _test_symbols)
      OR COALESCE(json_extract(en.meta,'$.header_path'),json_extract(en.meta,'$.path')) IN (SELECT path FROM files WHERE provenance='test')`);
  const edges = raw
    .prepare(
      `DELETE FROM edges WHERE type LIKE '%:%' AND (src IN (SELECT id FROM _test_symbols) OR dst IN (SELECT id FROM _test_symbols))`,
    )
    .run().changes;
  // Survivors keep their production evidence; a test is not their definition.
  raw.exec(`UPDATE entities SET defined_by=NULL WHERE defined_by IN (SELECT id FROM _test_symbols)
    AND EXISTS (SELECT 1 FROM edges e WHERE e.src=entities.id OR e.dst=entities.id)`);
  const orphaned = `SELECT c.id FROM _test_candidates c WHERE NOT EXISTS (SELECT 1 FROM edges e WHERE e.src=c.id OR e.dst=c.id)`;
  const entities = raw.prepare(`DELETE FROM entities WHERE id IN (${orphaned})`).run().changes;
  const entryPoints = raw
    .prepare('DELETE FROM entry_points WHERE symbol_id IN (SELECT id FROM _test_symbols)')
    .run().changes;
  raw.exec('DROP TABLE _test_symbols; DROP TABLE _test_candidates');
  return { edges: Number(edges), entities: Number(entities), entryPoints: Number(entryPoints) };
}
