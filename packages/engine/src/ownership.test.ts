import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GraphDb } from '@saguri/core';
import { indexGraph } from './index.ts';
const write = (root: string, path: string, source: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), source);
};
test('ownership and auxiliary inventory edits preserve canonical incremental/fresh equivalence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-owner-integrated-')),
    fresh = mkdtempSync(join(tmpdir(), 'sgr-owner-fresh-'));
  const config = JSON.stringify({
    provenance: [{ pattern: 'plugins/bundled/**', provenance: 'third_party' }],
  });
  const files = {
    'plugins/client/main.php':
      '<?php\n/*\nPlugin Name: Client\nVersion: 1\n*/\nfunction start(){shared();} add_action("init","start");',
    'plugins/bundled/main.php': '<?php\n/*\nPlugin Name: Bundled\nVersion: 1\n*/\nfunction shared(){}',
    'themes/client/style.css': '/*\nTheme Name: Client Theme\nVersion: 1\n*/',
  };
  const options = { parallel: false, canonical: true };
  try {
    for (const [path, source] of Object.entries(files)) write(root, path, source);
    await indexGraph(root, options);
    write(root, '.saguri.json', config);
    const ownership = await indexGraph(root, options);
    assert.ok('parsed' in ownership);
    assert.equal(ownership.parsed, 0);
    assert.ok('clusters' in ownership && ownership.clusters);
    files['themes/client/style.css'] = '/*\nTheme Name: Client Theme\nVersion: 2\n*/';
    write(root, 'themes/client/style.css', files['themes/client/style.css']);
    const auxiliary = await indexGraph(root, options);
    assert.ok('parsed' in auxiliary);
    assert.equal(auxiliary.parsed, 0);
    assert.equal(auxiliary.auxiliary, 1);
    assert.ok(auxiliary.clusters);
    const db = GraphDb.open({ root, readonly: true });
    try {
      assert.equal(
        (
          db.db
            .prepare(
              "SELECT count(*) c FROM cluster_members cm JOIN symbols s ON s.id=cm.symbol_id JOIN files f ON f.id=s.file_id WHERE f.provenance='third_party'",
            )
            .get() as { c: number }
        ).c,
        0,
      );
      assert.equal(
        JSON.parse(
          (db.db.prepare("SELECT meta FROM entities WHERE kind='theme'").get() as { meta: string }).meta,
        ).version,
        '2',
      );
      assert.ok((db.db.prepare('SELECT count(*) c FROM flows').get() as { c: number }).c > 0);
    } finally {
      db.close();
    }
    for (const [path, source] of Object.entries(files)) write(fresh, path, source);
    write(fresh, '.saguri.json', config);
    await indexGraph(fresh, options);
    assert.deepEqual(
      readFileSync(join(root, '.saguri/graph.sqlite')),
      readFileSync(join(fresh, '.saguri/graph.sqlite')),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(fresh, { recursive: true, force: true });
  }
});

test('ownership boundary changes recompute affected flow expansions to match fresh indexing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-owner-flow-')),
    fresh = mkdtempSync(join(tmpdir(), 'sgr-owner-flow-fresh-'));
  const files = {
    'start.js': "import {middle} from './middle.js'; export function start(){middle();}",
    'middle.js': "import {tail} from './tail.js'; export function middle(){tail();}",
    'tail.js': 'export function tail(){return 42;}',
  };
  const config = JSON.stringify({ provenance: [{ pattern: 'middle.js', provenance: 'third_party' }] });
  const flows = (root: string) => {
    const db = GraphDb.open({ root, readonly: true });
    try {
      return db.db
        .prepare(
          'SELECT fs.flow_id,fs.node_id,fs.depth,fs.confidence FROM flow_steps fs ORDER BY fs.flow_id,fs.node_id',
        )
        .all();
    } finally {
      db.close();
    }
  };
  try {
    for (const [path, source] of Object.entries(files)) write(root, path, source);
    await indexGraph(root, { parallel: false });
    write(root, '.saguri.json', config);
    const updated = await indexGraph(root, { parallel: false });
    assert.ok('flows' in updated);
    assert.ok(updated.flows && updated.flows.recomputed > 0);
    for (const [path, source] of Object.entries(files)) write(fresh, path, source);
    write(fresh, '.saguri.json', config);
    await indexGraph(fresh, { parallel: false });
    assert.deepEqual(flows(root), flows(fresh));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(fresh, { recursive: true, force: true });
  }
});

test('an edited or removed Vite alias links the files that import through it again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-vite-'));
  const target = () => {
    const db = GraphDb.open({ root, local: true, readonly: true });
    try {
      return (
        db.db
          .query<{ path: string }, []>(
            "SELECT f.path FROM refs r JOIN symbols s ON s.id=r.resolved_symbol JOIN files f ON f.id=s.file_id WHERE r.name='go' AND r.role='call' AND r.confidence=0.95",
          )
          .get()?.path ?? null
      );
    } finally {
      db.close();
    }
  };
  const alias = (folder: string) =>
    writeFileSync(
      join(root, 'vite.config.js'),
      `export default { resolve: { alias: { '@': path.resolve(__dirname, '${folder}') } } };`,
    );
  try {
    for (const folder of ['one', 'two']) {
      mkdirSync(join(root, folder));
      writeFileSync(join(root, folder, 'go.js'), 'export function go(){}');
    }
    writeFileSync(join(root, 'app.js'), "import { go } from '@/go';\nexport function run(){go();}");
    alias('one');
    await indexGraph(root, { parallel: false });
    assert.equal(target(), 'one/go.js');
    alias('two');
    await indexGraph(root, { parallel: false });
    assert.equal(target(), 'two/go.js');
    rmSync(join(root, 'vite.config.js'));
    await indexGraph(root, { parallel: false });
    assert.equal(target(), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
