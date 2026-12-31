import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { runWordPressFacts } from './facts.ts';

test('data stores, interactivity imports and template directives are partial facts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-frontend-'));
  const db = GraphDb.open({ root, path: ':memory:' });
  try {
    writeFileSync(
      join(root, 'app.js'),
      `import {createReduxStore as create} from '@wordpress/data';
import {store as interactive} from '@wordpress/interactivity';
create('acme/data', {}); wp.data.select('core/editor'); wp.data.dispatch('acme/data'); interactive('acme/counter', {}); store('wrong', {});`,
    );
    writeFileSync(
      join(root, 'view.html'),
      '<div data-wp-interactive="acme/counter" data-wp-on--click="actions.increment"></div>',
    );
    await index({ root, db, registry: buildRegistry() });
    runWordPressFacts(db, root);
    const stores = db.db
      .prepare(
        "SELECT kind,name FROM entities WHERE kind IN ('data_store','interactive_store') ORDER BY name",
      )
      .all();
    assert.deepEqual(stores, [
      { kind: 'interactive_store', name: 'acme/counter' },
      { kind: 'data_store', name: 'acme/data' },
      { kind: 'data_store', name: 'core/editor' },
    ]);
    assert.equal(
      (
        db.db.prepare("SELECT count(*) n FROM entities WHERE kind='interactive_directive'").get() as {
          n: number;
        }
      ).n,
      2,
    );
    assert.ok(db.db.prepare("SELECT 1 FROM edges WHERE type='wordpress:writes' AND confidence=0.8").get());
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('asset manifests and block file fields alias build output without creating build symbols', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-assets-'));
  const db = GraphDb.open({ root, path: ':memory:' });
  const files = {
    'src/index.ts': 'export function source() {}',
    'src/render.php': '<?php function render_source() {}',
    'build/index.js': 'function compiled_duplicate() {}',
    'build/render.php': '<?php function compiled_render() {}',
    'build/index.asset.php':
      "<?php return array('dependencies' => array('wp-element', 'wp-i18n'), 'version' => 'abc');",
    'build/block.json': JSON.stringify({
      name: 'acme/card',
      editorScript: 'file:./index.js',
      render: 'file:./render.php',
    }),
  };
  try {
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), source);
    }
    await index({ root, db, registry: buildRegistry() });
    runWordPressFacts(db, root);
    assert.deepEqual(
      db.db.prepare("SELECT alias,target FROM aliases WHERE alias LIKE 'build/%' ORDER BY alias").all(),
      [
        { alias: 'build/index.asset.php', target: 'src/index.ts' },
        { alias: 'build/index.js', target: 'src/index.ts' },
        { alias: 'build/render.php', target: 'src/render.php' },
      ],
    );
    assert.equal(
      (
        db.db
          .prepare(
            "SELECT count(*) n FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.path LIKE 'build/%'",
          )
          .get() as { n: number }
      ).n,
      0,
    );
    assert.equal(
      (db.db.prepare("SELECT count(*) n FROM entities WHERE name LIKE 'file:%'").get() as { n: number }).n,
      0,
    );
    const meta = JSON.parse(
      (
        db.db.prepare("SELECT meta FROM entities WHERE kind='block' AND name='acme/card'").get() as {
          meta: string;
        }
      ).meta,
    );
    assert.equal(meta.source_editorScript, 'src/index.ts');
    assert.equal(meta.source_render, 'src/render.php');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
