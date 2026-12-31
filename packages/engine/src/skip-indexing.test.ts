import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { GraphDb } from '@saguri/core';
import type { ProvenanceRule } from '@saguri/registry';
import { buildRegistry } from '@saguri/registry/packs';
import { provenanceSignature } from '@saguri/indexer';
import { indexGraph } from './index.ts';
import { ingestionStamp, unchangedIndex } from './preflight.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const bundled = 'plugins/bundled/main.php';
const client = 'plugins/client/main.php';
const files = {
  [bundled]:
    '<?php\n/*\nPlugin Name: Bundled\nVersion: 1.2\nAuthor: Vendor\n*/\nfunction vendor_fire(){do_action("vendor_only"); apply_filters("vendor_filter", 1);}',
  'plugins/bundled/internal/lib.php': '<?php function vendor_helper(){return 1;}',
  'plugins/bundled/custom/bridge.php': '<?php function client_bridge(){return 2;}',
  [client]:
    '<?php\n/*\nPlugin Name: Client\nVersion: 3\n*/\nfunction client_listener(){} add_action("vendor_only", "client_listener"); add_filter("vendor_filter", "client_listener");',
  'themes/bundled/style.css': '/*\nTheme Name: Bundled Theme\nVersion: 4.5\nAuthor: Theme Vendor\n*/',
  'themes/bundled/functions.php': '<?php function theme_vendor(){}',
  'themes/bundled/theme.json': '{"version":3}',
};
const rules: readonly ProvenanceRule[] = [
  { pattern: 'plugins/bundled/**', provenance: 'third_party', index: false },
  { pattern: 'plugins/bundled/custom/**', provenance: 'first_party', index: true },
  { pattern: 'themes/bundled/**', provenance: 'third_party', index: false },
];
function write(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sgr-skip-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) write(root, path, text);
  return root;
}
const snapshot = (root: string) => JSON.parse(readFileSync(join(root, '.saguri/status.json'), 'utf8'));
function inspect<T>(root: string, fn: (db: GraphDb) => T) {
  const db = GraphDb.open({ root, readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function unit(root: string, name: string) {
  return inspect(root, (db) => {
    const row = db.db
      .prepare("SELECT meta,defined_by FROM entities WHERE name=? AND kind IN ('plugin','theme')")
      .get(name) as { meta: string; defined_by: string | null };
    assert.ok(row);
    return { ...JSON.parse(row.meta), defined_by: row.defined_by };
  });
}
function verifiedStatus(root: string) {
  const result = spawnSync(
    process.execPath,
    [
      new URL('../../cli/src/bin.ts', import.meta.url).pathname,
      'status',
      '--repo',
      root,
      '--verify',
      '--json',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('skipped code has no graph facts; inventory, listeners, exceptions and verified Git identity remain', async () => {
  const root = fixture();
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('add', '.');
  git('commit', '-m', 'fixture');
  const options = { parallel: false, provenanceRules: rules };
  const first = await indexGraph(root, options);
  assert.ok('parsed' in first);
  assert.equal(first.status, 'ok');
  assert.equal(first.parsed, 2);
  assert.deepEqual(first.skipped_by_rule, {
    files: 5,
    by_pattern: { 'plugins/bundled/**': 2, 'themes/bundled/**': 3 },
  });
  assert.equal(snapshot(root).snapshot_identity.source_sha_verified, true);
  assert.deepEqual(snapshot(root).skipped_by_rule, first.skipped_by_rule);
  inspect(root, (db) => {
    assert.deepEqual(db.db.prepare('SELECT path FROM files ORDER BY path').all(), [
      { path: 'plugins/bundled/custom/bridge.php' },
      { path: client },
    ]);
    assert.ok(
      !db.db
        .prepare("SELECT id FROM symbols WHERE name IN ('vendor_fire','vendor_helper','theme_vendor')")
        .get(),
    );
    assert.ok(db.db.prepare("SELECT id FROM symbols WHERE name='client_bridge'").get());
    assert.equal(
      (
        db.db
          .prepare(
            "SELECT count(*) c FROM refs r JOIN files f ON f.id=r.file_id WHERE f.path LIKE 'themes/bundled/%' OR f.path=?",
          )
          .get(bundled) as { c: number }
      ).c,
      0,
    );
    for (const name of ['vendor_only', 'vendor_filter']) {
      const hook = db.db.prepare('SELECT id FROM entities WHERE name=?').get(name) as { id: string };
      assert.ok(hook);
      const listener = db.db
        .prepare("SELECT meta FROM edges WHERE dst=? AND type='wp:listens'")
        .get(hook.id) as { meta: string };
      assert.ok(listener);
      assert.ok(JSON.parse(listener.meta).call_sites.some((site: { path: string }) => site.path === client));
      assert.ok(db.db.prepare("SELECT src FROM edges WHERE src=? AND type='wp:dispatches'").get(hook.id));
      assert.ok(!db.db.prepare("SELECT src FROM edges WHERE dst=? AND type='wp:fires'").get(hook.id));
    }
  });
  const plugin = unit(root, 'Bundled');
  assert.equal(plugin.version, '1.2');
  assert.equal(plugin.slug, 'bundled');
  assert.equal(plugin.author, 'Vendor');
  assert.equal(plugin.unit_path, 'plugins/bundled');
  assert.equal(plugin.header_path, bundled);
  assert.equal(plugin.provenance, 'third_party');
  assert.equal(plugin.file_count, 3);
  assert.equal(plugin.defined_by, null);
  assert.equal(unit(root, 'Bundled Theme').version, '4.5');
  assert.equal(verifiedStatus(root).stale, false);
  const noOp = await indexGraph(root, options);
  assert.ok('parsed' in noOp);
  assert.equal(noOp.parsed, 0);
  assert.equal(noOp.flows, null);
  // A skipped body neither changes indexed identity nor makes source verification fail.
  write(root, 'plugins/bundled/internal/lib.php', '<?php function changed_vendor(){}');
  const bodyEdit = await indexGraph(root, options);
  assert.ok('parsed' in bodyEdit);
  assert.equal(bodyEdit.parsed, 0);
  assert.equal(bodyEdit.flows, null);
  assert.equal(snapshot(root).snapshot_identity.clean, false);
  assert.equal(snapshot(root).snapshot_identity.source_sha_verified, true);
  assert.equal(verifiedStatus(root).stale, false);
});

test('config toggles remove stale facts, restore only affected source, and match fresh canonical indexing', async () => {
  const root = fixture(),
    fresh = fixture();
  const config = (root: string, value: readonly ProvenanceRule[]) =>
    write(root, '.saguri.json', JSON.stringify({ provenance: value }));
  const options = { parallel: false, canonical: true };
  await indexGraph(root, options);
  const originalSignature = snapshot(root).snapshot_identity.provenance_signature;
  config(root, rules);
  const disabled = await indexGraph(root, options);
  assert.ok('parsed' in disabled);
  assert.equal(disabled.parsed, 0);
  assert.equal(disabled.removed, 5);
  assert.notEqual(snapshot(root).snapshot_identity.provenance_signature, originalSignature);
  assert.equal(unit(root, 'Bundled').version, '1.2');
  inspect(root, (db) => {
    assert.ok(!db.db.prepare("SELECT id FROM symbols WHERE name='vendor_fire'").get());
    assert.equal(
      (db.db.prepare("SELECT count(*) c FROM edges WHERE type='wp:fires'").get() as { c: number }).c,
      0,
    );
    assert.ok(db.db.prepare("SELECT id FROM entities WHERE name='vendor_only'").get());
    assert.ok(!db.db.prepare("SELECT name FROM symbol_fts WHERE name='vendor_fire'").get());
  });
  config(fresh, rules);
  await indexGraph(fresh, options);
  assert.deepEqual(
    readFileSync(join(root, '.saguri/graph.sqlite')),
    readFileSync(join(fresh, '.saguri/graph.sqlite')),
  );
  const enabled = rules.map((rule) =>
    rule.pattern === 'plugins/bundled/**' ? { ...rule, index: true } : rule,
  );
  config(root, enabled);
  assert.equal(verifiedStatus(root).provenance_mismatch, true);
  const restored = await indexGraph(root, options);
  assert.ok('parsed' in restored);
  assert.equal(restored.parsed, 2);
  assert.equal(restored.unchanged, 2);
  assert.equal(restored.skipped_by_rule.files, 3);
  inspect(root, (db) => assert.ok(db.db.prepare("SELECT src FROM edges WHERE type='wp:fires'").get()));
  assert.equal(verifiedStatus(root).stale, false);
});

test('skipped inventory header edits and discovery changes refresh inventory without parsing', async () => {
  const root = fixture(),
    options = { parallel: false, provenanceRules: rules };
  await indexGraph(root, options);
  const identity = snapshot(root).snapshot_identity.indexed_content_hash;
  write(root, bundled, files[bundled].replace('Version: 1.2', 'Version: 2.0'));
  assert.equal(verifiedStatus(root).inventory_mismatch, true);
  const edited = await indexGraph(root, options);
  assert.ok('parsed' in edited);
  assert.equal(edited.parsed, 0);
  assert.equal(unit(root, 'Bundled').version, '2.0');
  assert.equal(snapshot(root).snapshot_identity.indexed_content_hash, identity);
  write(root, 'plugins/bundled/new.php', '<?php function another_vendor(){}');
  const added = await indexGraph(root, options);
  assert.ok('parsed' in added);
  assert.equal(added.parsed, 0);
  assert.equal(unit(root, 'Bundled').file_count, 4);
  assert.equal(added.skipped_by_rule.files, 6);
  rmSync(join(root, 'themes/bundled'), { recursive: true });
  await indexGraph(root, options);
  inspect(root, (db) => assert.ok(!db.db.prepare("SELECT id FROM entities WHERE kind='theme'").get()));
});

test('a fully skipped root keeps single-file plugin and theme inventory with no graph source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-skip-root-'));
  roots.push(root);
  write(root, 'widget.php', '<?php\n/*\nPlugin Name: Root Widget\nVersion: 7\n*/\nfunction widget(){}');
  write(root, 'style.css', '/*\nTheme Name: Root Theme\nVersion: 8\n*/');
  const options = {
    parallel: false,
    provenanceRules: [{ pattern: '**', provenance: 'third_party', index: false }] as const,
  };
  const first = await indexGraph(root, options);
  assert.ok('parsed' in first);
  assert.equal(first.status, 'ok');
  assert.equal(first.parsed, 0);
  assert.equal(first.skipped_by_rule.files, 2);
  assert.equal(unit(root, 'Root Widget').version, '7');
  assert.equal(unit(root, 'Root Theme').version, '8');
  inspect(root, (db) => {
    for (const table of ['files', 'symbols', 'refs', 'edges', 'flows', 'clusters']) {
      assert.equal((db.db.prepare(`SELECT count(*) c FROM ${table}`).get() as { c: number }).c, 0);
    }
  });
  const unchanged = await indexGraph(root, options);
  assert.ok('parsed' in unchanged);
  assert.equal(unchanged.flows, null);
});

test('preflight does not report fresh when an unchanged file is recorded in the wrong source/auxiliary role', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-skip-'));
  roots.push(root);
  write(root, 'app.py', 'def own():\n    pass\n');
  write(root, 'build/hooks.py', 'def built_hook():\n    pass\n');
  const auxiliary: ProvenanceRule[] = [{ pattern: 'build/**', provenance: 'first_party' }];
  const source: ProvenanceRule[] = [{ pattern: 'build/**', provenance: 'first_party', index: true }];
  const registry = buildRegistry(),
    stamp = ingestionStamp(registry);
  const preflight = (rules: readonly ProvenanceRule[]) => {
    const db = GraphDb.open({ root, local: true, readonly: true });
    try {
      return unchangedIndex(db, registry, stamp, false, false, rules);
    } finally {
      db.close();
    }
  };
  await indexGraph(root, { parallel: false, provenanceRules: source });
  assert.ok(preflight(source));
  await indexGraph(root, { parallel: false, provenanceRules: auxiliary });
  assert.ok(preflight(auxiliary));
  // An index stamped for one rule set but holding the other role's rows is stale, whatever the hashes say.
  for (const [recorded, current] of [
    [auxiliary, source],
    [source, auxiliary],
  ] as const) {
    await indexGraph(root, { parallel: false, provenanceRules: recorded });
    const db = GraphDb.open({ root, local: true });
    try {
      db.setMeta('provenance_signature', provenanceSignature(root, registry, current));
    } finally {
      db.close();
    }
    assert.equal(preflight(current), null);
  }
});
