import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { runWordPressFacts } from './facts.ts';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
test('inventory preserves equal plugin names by unit path and discovers theme CSS', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-inventory-'));
  roots.push(root);
  const files = {
    'plugins/one/main.php':
      '<?php\n/*\nPlugin Name: Shared Name\nVersion: 1.2\nAuthor: Third Party\n*/\nfunction one() {}',
    'wp-content/plugins/two/main.php':
      '<?php\n/*\nPlugin Name: Shared Name\nVersion: 2.3\nAuthor: Client\n*/\nfunction two() {}',
    'wp-content/themes/client/style.css': '/*\nTheme Name: Client Theme\nVersion: 3.4\nAuthor: Client\n*/',
    'wp-content/themes/client/theme.json': '{"version":3}',
    'plugins/one/nested/false.php': '<?php\n/*\nPlugin Name: Nested fake\n*/',
  };
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  writeFileSync(
    join(root, '.saguri.json'),
    JSON.stringify({ provenance: [{ pattern: 'plugins/one/**', provenance: 'third_party' }] }),
  );
  const db = GraphDb.open({ path: ':memory:', root }),
    registry = buildRegistry();
  try {
    await index({ root, db, registry });
    runWordPressFacts(db, root);
    const units = db.db
      .prepare("SELECT id,kind,name,meta FROM entities WHERE kind IN ('plugin','theme') ORDER BY kind,id")
      .all() as { id: string; kind: string; name: string; meta: string }[];
    assert.equal(units.length, 3);
    assert.equal(new Set(units.map((u) => u.id)).size, 3);
    const one = units.map((u) => JSON.parse(u.meta)).find((u) => u.unit_path === 'plugins/one');
    assert.equal(one.version, '1.2');
    assert.equal(one.provenance, 'third_party');
    assert.equal(one.file_count, 2);
    const theme = units.find((u) => u.kind === 'theme')!;
    assert.equal(theme.name, 'Client Theme');
    assert.equal(JSON.parse(theme.meta).version, '3.4');
    assert.equal(
      (
        db.db
          .prepare("SELECT count(*) c FROM edges WHERE dst=? AND type='wordpress:belongs_to'")
          .get(units.find((u) => JSON.parse(u.meta).unit_path === 'plugins/one')!.id) as { c: number }
      ).c,
      2,
    );
    writeFileSync(
      join(root, 'wp-content/themes/client/style.css'),
      '/*\nTheme Name: Client Theme\nVersion: 3.5\n*/',
    );
    const incremental = await index({ root, db, registry });
    assert.equal(incremental.parsed, 0);
    assert.equal(incremental.auxiliary, 1);
    assert.ok(incremental.changedPaths.includes('wp-content/themes/client/style.css'));
    runWordPressFacts(db, root);
    assert.equal(
      JSON.parse(
        (db.db.prepare('SELECT meta FROM entities WHERE id=?').get(theme.id) as { meta: string }).meta,
      ).version,
      '3.5',
    );
  } finally {
    db.close();
  }
});

test('single-file plugins remain distinct and duplicate folder headers surface ambiguity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-inventory-duplicates-'));
  roots.push(root);
  const files = {
    'plugins/alpha.php': '<?php\n/*\nPlugin Name: Alpha\nVersion: 1\n*/',
    'plugins/beta.php': '<?php\n/*\nPlugin Name: Beta\nVersion: 2\n*/',
    'plugins/widget/alternative.php': '<?php\n/*\nPlugin Name: Alternative\n*/',
    'plugins/widget/widget.php': '<?php\n/*\nPlugin Name: Widget\nVersion: 3\n*/',
  };
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    await index({ root, db, registry: buildRegistry() });
    const pass = runWordPressFacts(db, root);
    const { findEntity } = await import('@saguri/query');
    const plugins = findEntity(db, { kind: 'plugin' }).items;
    assert.equal(plugins.length, 3);
    assert.deepEqual(plugins.map((p) => p.name).sort(), ['Alpha', 'Beta', 'Widget']);
    const widget = plugins.find((p) => p.name === 'Widget')!;
    assert.equal(widget.path, 'plugins/widget/widget.php');
    assert.equal(widget.metadata!.version, '3');
    assert.equal(widget.metadata!.unit_path, 'plugins/widget');
    assert.deepEqual(widget.metadata!.header_candidates, [
      'plugins/widget/alternative.php',
      'plugins/widget/widget.php',
    ]);
    assert.ok(pass.notes.some((note) => note.includes('multiple plugin headers')));
    assert.equal(plugins.find((p) => p.name === 'Alpha')!.metadata!.unit_path, 'plugins/alpha.php');
  } finally {
    db.close();
  }
});

test('root inventory slugs depend on source headers rather than checkout directory names', async () => {
  const first = mkdtempSync(join(tmpdir(), 'sgr-root-one-')),
    second = mkdtempSync(join(tmpdir(), 'sgr-root-two-'));
  roots.push(first, second);
  const snapshots: unknown[] = [];
  for (const root of [first, second]) {
    writeFileSync(join(root, 'widget.php'), '<?php\n/*\nPlugin Name: Root Widget\nVersion: 1\n*/');
    writeFileSync(
      join(root, 'style.css'),
      '/*\nTheme Name: Root Theme\nText Domain: root-theme\nVersion: 1\n*/',
    );
    const db = GraphDb.open({ path: ':memory:', root });
    try {
      await index({ root, db, registry: buildRegistry() });
      runWordPressFacts(db, root);
      const units = db.db
        .prepare("SELECT id,name,meta FROM entities WHERE kind IN ('plugin','theme') ORDER BY id")
        .all() as { id: string; name: string; meta: string }[];
      snapshots.push(units);
      assert.equal(JSON.parse(units.find((unit) => unit.name === 'Root Widget')!.meta).slug, 'widget');
      assert.equal(JSON.parse(units.find((unit) => unit.name === 'Root Theme')!.meta).slug, 'root-theme');
    } finally {
      db.close();
    }
  }
  assert.deepEqual(snapshots[0], snapshots[1]);
});
