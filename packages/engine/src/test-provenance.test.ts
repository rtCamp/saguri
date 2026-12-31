import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GraphDb } from '@saguri/core';
import { indexGraph } from './index.ts';

const write = (root: string, path: string, source: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), source);
};
// A plugin whose test suite registers its own taxonomy, hook and option -- the
// plugin-elementary shape, where the only taxonomy and option reads came from tests.
const files: Record<string, string> = {
  'plugin.php':
    '<?php\n/*\nPlugin Name: Client\nVersion: 1\n*/\nfunction client_boot(){ return get_option("client_features"); }\nadd_action("init","client_boot");\n',
  'tests/php/BootTest.php':
    '<?php\nclass BootTest {\n public function test_boot(){ register_taxonomy("fixture_genre","post"); get_option("fixture_only_option"); get_option("client_features"); add_action("fixture_hook",[$this,"on_fixture"]); client_boot(); }\n public function on_fixture(){ client_boot(); }\n}\n',
  'tests/js/boot.test.js': 'export function exercisesBoot(){ return 1; }\n',
};
const facts = (root: string) => {
  const db = GraphDb.open({ root, readonly: true });
  try {
    const one = <T>(sql: string) => db.db.prepare(sql).all() as T[];
    return {
      entities: one<{ kind: string; name: string }>('SELECT kind,name FROM entities ORDER BY kind,name').map(
        (row) => `${row.kind}:${row.name}`,
      ),
      testEdges: one<{ c: number }>(
        "SELECT count(*) c FROM edges e WHERE e.type LIKE '%:%' AND (EXISTS(SELECT 1 FROM symbols s JOIN files f ON f.id=s.file_id WHERE s.id IN(e.src,e.dst) AND f.provenance='test'))",
      )[0]!.c,
      testEntries: one<{ c: number }>(
        "SELECT count(*) c FROM entry_points ep JOIN symbols s ON s.id=ep.symbol_id JOIN files f ON f.id=s.file_id WHERE f.provenance='test'",
      )[0]!.c,
      testFlows: one<{ c: number }>(
        "SELECT count(*) c FROM flows fl JOIN symbols s ON s.id=fl.entry_id JOIN files f ON f.id=s.file_id WHERE f.provenance='test'",
      )[0]!.c,
      testClusterMembers: one<{ c: number }>(
        "SELECT count(*) c FROM cluster_members cm JOIN symbols s ON s.id=cm.symbol_id JOIN files f ON f.id=s.file_id WHERE f.provenance='test'",
      )[0]!.c,
      testCallers: one<{ c: number }>(
        "SELECT count(*) c FROM edges e JOIN symbols a ON a.id=e.src JOIN files f ON f.id=a.file_id JOIN symbols b ON b.id=e.dst WHERE e.type='calls' AND f.provenance='test' AND b.name='client_boot'",
      )[0]!.c,
      flows: one<{ c: number }>('SELECT count(*) c FROM flows')[0]!.c,
    };
  } finally {
    db.close();
  }
};

test('test code stays out of framework entities, entry points, flows and clusters, but its calls remain', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-test-prov-'));
  try {
    for (const [path, source] of Object.entries(files)) write(root, path, source);
    await indexGraph(root, { parallel: false });
    const result = facts(root);
    assert.ok(result.entities.includes('option:client_features'), result.entities.join(','));
    assert.ok(result.entities.includes('action:init'));
    for (const name of ['taxonomy:fixture_genre', 'option:fixture_only_option', 'action:fixture_hook'])
      assert.ok(!result.entities.includes(name), `${name} came from a test`);
    assert.equal(result.testEdges, 0);
    assert.equal(result.testEntries, 0);
    assert.equal(result.testFlows, 0);
    assert.equal(result.testClusterMembers, 0);
    assert.ok(result.flows > 0);
    // "Who calls this" still sees the tests, labelled as such.
    assert.ok(result.testCallers > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('claiming tests as first-party restores their facts incrementally, matching a fresh index', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-test-prov-inc-')),
    fresh = mkdtempSync(join(tmpdir(), 'sgr-test-prov-fresh-'));
  const config = JSON.stringify({ provenance: [{ pattern: 'tests/**', provenance: 'first_party' }] });
  try {
    for (const [path, source] of Object.entries(files)) {
      write(root, path, source);
      write(fresh, path, source);
    }
    await indexGraph(root, { parallel: false });
    write(root, '.saguri.json', config);
    write(fresh, '.saguri.json', config);
    const updated = await indexGraph(root, { parallel: false });
    assert.ok('parsed' in updated);
    assert.equal(updated.parsed, 0);
    await indexGraph(fresh, { parallel: false });
    const incremental = facts(root),
      clean = facts(fresh);
    for (const name of ['taxonomy:fixture_genre', 'option:fixture_only_option', 'action:fixture_hook'])
      assert.ok(incremental.entities.includes(name), name);
    assert.deepEqual(incremental, clean);
    // And back again: removing the rule prunes them on the next incremental run.
    rmSync(join(root, '.saguri.json'));
    rmSync(join(fresh, '.saguri.json'));
    await indexGraph(root, { parallel: false });
    assert.ok(!facts(root).entities.includes('taxonomy:fixture_genre'));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(fresh, { recursive: true, force: true });
  }
});

test('facts a test derives about production code are not recorded either', async () => {
  // Neither endpoint is a test symbol here: the test wires a production callback
  // to a fixture hook, enqueues a fixture script and ships a fixture block.json.
  const root = mkdtempSync(join(tmpdir(), 'sgr-test-prov-derived-'));
  try {
    write(
      root,
      'plugin.php',
      '<?php\n/*\nPlugin Name: Client\nVersion: 1\n*/\nfunction production_handler(){ return 1; }\nadd_action("init","production_handler");\n',
    );
    write(
      root,
      'tests/php/WiringTest.php',
      '<?php\nclass WiringTest {\n public function test_wiring(){ add_action("fixture_only_hook","production_handler"); add_filter("fixture_only_filter","production_handler"); wp_enqueue_script("fixture-script","/x.js",["fixture-dep"]); }\n}\n',
    );
    write(root, 'tests/fixtures/block.json', JSON.stringify({ name: 'fixture/block', title: 'Fixture' }));
    await indexGraph(root, { parallel: false });
    const db = GraphDb.open({ root, readonly: true });
    try {
      const names = (
        db.db.prepare('SELECT kind,name FROM entities ORDER BY kind,name').all() as {
          kind: string;
          name: string;
        }[]
      ).map((row) => `${row.kind}:${row.name}`);
      for (const name of [
        'action:fixture_only_hook',
        'filter:fixture_only_filter',
        'script:fixture-script',
        'script:fixture-dep',
        'block:fixture/block',
      ])
        assert.ok(!names.includes(name), `${name} came from a test`);
      assert.ok(names.includes('action:init'));
      const entries = db.db
        .prepare(
          "SELECT count(*) c FROM flows fl JOIN symbols s ON s.id=fl.entry_id WHERE s.name='production_handler'",
        )
        .get() as { c: number };
      assert.equal(entries.c, 1, 'one flow, from the production registration');
      // The hidden call sites are back after the passes.
      assert.ok(
        (
          db.db
            .prepare(
              "SELECT count(*) c FROM refs r JOIN files f ON f.id=r.file_id WHERE f.provenance='test' AND r.name='add_action'",
            )
            .get() as { c: number }
        ).c > 0,
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fixture manifests and hook declarations under tests are not read as the product', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-test-prov-fixtures-'));
  try {
    write(root, 'app/hooks.py', 'app_name = "app"\nscheduler_events = {"daily": ["app.tasks.nightly"]}\n');
    write(root, 'app/tasks.py', 'def nightly():\n    pass\n\ndef hourly():\n    pass\n');
    // A fixture app the test suite loads, pointing at production code.
    write(
      root,
      'tests/fixtures/hooks.py',
      'app_name = "fixture"\nscheduler_events = {"hourly": ["app.tasks.hourly"]}\n',
    );
    write(root, 'package.json', JSON.stringify({ name: 'client', dependencies: { 'left-pad': '1.0.0' } }));
    write(
      root,
      'tests/fixtures/package.json',
      JSON.stringify({ name: 'fixture', dependencies: { 'fixture-only-dep': '1.0.0' } }),
    );
    const check = async () => {
      const db = GraphDb.open({ root, readonly: true });
      try {
        const names = (
          db.db.prepare('SELECT kind,name FROM entities ORDER BY kind,name').all() as {
            kind: string;
            name: string;
          }[]
        ).map((row) => `${row.kind}:${row.name}`);
        assert.ok(
          names.some((name) => name.startsWith('package:left-pad')),
          names.join(','),
        );
        assert.ok(!names.some((name) => name.includes('fixture-only-dep')), 'fixture manifest dependency');
        assert.ok(!names.some((name) => name.includes('tests/fixtures')), 'fixture manifest entity');
        const hourly = db.db
          .prepare(
            "SELECT count(*) c FROM edges e JOIN symbols s ON s.id=e.dst WHERE s.name='hourly' AND e.type LIKE '%:%'",
          )
          .get() as { c: number };
        assert.equal(hourly.c, 0, 'fixture scheduler entry');
        const nightly = db.db
          .prepare(
            "SELECT count(*) c FROM edges e JOIN symbols s ON s.id=e.dst WHERE s.name='nightly' AND e.type LIKE '%:%'",
          )
          .get() as { c: number };
        assert.ok(nightly.c > 0, 'production scheduler entry');
      } finally {
        db.close();
      }
    };
    await indexGraph(root, { parallel: false });
    await check();
    // An index from before tests had a provenance converges on the next incremental run.
    const db = GraphDb.open({ root });
    try {
      db.db.run("UPDATE files SET provenance='first_party'");
      db.setMeta('provenance_signature', 'before-test-provenance');
    } finally {
      db.close();
    }
    await indexGraph(root, { parallel: false });
    await check();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
