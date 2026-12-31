import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { GraphDb, publishCanonical } from '@saguri/core';
import { ingest } from './pipeline.ts';

const flags = new Map<string, string | true>([
  ['no-parallel', true],
  ['no-clusters', true],
]);
const graph = (root: string) => readFileSync(join(root, '.saguri', 'graph.sqlite'));
const canonical = (root: string) => {
  const db = GraphDb.open({ root });
  db.setMeta('storage_format', 'canonical');
  publishCanonical(db);
};
const snapshot = (root: string) => {
  const db = GraphDb.open({ root, readonly: true });
  try {
    return Object.fromEntries(
      (
        db.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'symbol_fts%' ORDER BY name",
          )
          .all() as { name: string }[]
      ).map(({ name }) => [name, db.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]),
    );
  } finally {
    db.close();
  }
};
type Tree = Record<string, string>;
const writeTree = (root: string, tree: Tree) => {
  for (const [path, source] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
};

test('unchanged ingestion preserves bytes, explicit full and stale clusters bypass it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-noop-'));
  try {
    writeTree(root, { 'a.js': 'export function f(){return 1;}' });
    await ingest(root, flags);
    const original = graph(root);
    const noop = await ingest(root, flags);
    assert.ok('parsed' in noop);
    assert.equal(noop.parsed, 0);
    assert.equal(noop.resolution, null);
    assert.ok(original.equals(graph(root)));
    const full = await ingest(root, new Map([...flags, ['full', true]]));
    assert.ok('parsed' in full);
    assert.equal(full.parsed, 1);
    const clustered = await ingest(root, new Map([['no-parallel', true]]));
    assert.ok(clustered.clusters);
    const after = graph(root);
    await ingest(root, new Map([['no-parallel', true]]));
    assert.ok(after.equals(graph(root)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a skipped stage and a changed pipeline stamp cannot masquerade as a complete no-op', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-stage-'));
  try {
    writeTree(root, { 'a.php': '<?php function f(){return g();} function g(){return 1;}' });
    await ingest(root, new Map([...flags, ['no-resolve', true]]));
    const complete = await ingest(root, flags);
    assert.ok('resolution' in complete);
    assert.ok(complete.resolution);
    const db = GraphDb.open({ root });
    db.setMeta('ingest_complete', 'older-pipeline');
    db.close();
    const upgrade = await ingest(root, flags);
    assert.ok('resolution' in upgrade);
    assert.ok(upgrade.resolution);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const cases: { name: string; initial: Tree; edits: Tree[] }[] = [
  {
    name: 'duplicate declaration and deletion',
    initial: {
      'a.php': '<?php function unique_fn($x){return $x;}',
      'caller.php': '<?php function caller($x){return unique_fn($x);}',
    },
    edits: [{ 'b.php': '<?php function unique_fn($x){return $x+1;}' }, { 'a.php': '' }],
  },
  {
    name: 'new unrelated declaration and body edit',
    initial: {
      'lib.php': '<?php function stable(){return 1;}',
      'caller.php': '<?php function caller(){return stable();}',
    },
    edits: [
      { 'lib.php': '<?php function stable(){return 1;} function unrelated_probe(){return 41;}' },
      { 'lib.php': '<?php function stable(){return 2;} function unrelated_probe(){return 42;}' },
    ],
  },
  {
    name: 'return-type evidence from an unchanged file',
    initial: {
      'lib.php':
        '<?php class One { function go(){} } class Two { function go(){} } function make(): One {return new One();}',
      'caller.php': '<?php function caller(){make()->go();}',
    },
    edits: [
      { 'caller.php': '<?php function caller(){make()->go();}\n// comment' },
      {
        'lib.php':
          '<?php class One { function go(){} } class Two { function go(){} } function make(): Two {return new Two();}',
      },
    ],
  },
  {
    name: 'inheritance and signature changes',
    initial: {
      'base.php': '<?php class Base { function go($x){} } class Other { function go($x){} }',
      'mid.php': '<?php class Mid extends Base {}',
      'caller.php': '<?php function caller(Mid $m){$m->go(1);}',
    },
    edits: [
      { 'mid.php': '<?php class Mid extends Other {}' },
      { 'base.php': '<?php class Base { function go($x,$y){} } class Other { function go($x,$y){} }' },
    ],
  },
  {
    name: 'global type assignments',
    initial: {
      'types.php': '<?php class One { function go(){} } class Two { function go(){} }',
      'setup.php': '<?php function setup(){global $thing; $thing=new One();}',
      'caller.php': '<?php function caller(){global $thing; $thing->go();}',
    },
    edits: [{ 'setup.php': '<?php function setup(){global $thing; $thing=new Two();}' }],
  },
  {
    name: 'top-level global assignments',
    initial: {
      'types.php': '<?php class One { function go(){} } class Two { function go(){} }',
      'plugin.php': '<?php $thing=new One();',
      'caller.php': "<?php function caller(){global $thing; $thing->go(); $GLOBALS['thing']->go();}",
    },
    edits: [
      { 'plugin.php': '<?php $thing=new Two();' },
      { 'plugin.php': '<?php // instance created elsewhere' },
      { 'types.php': '<?php class One { function go(){} }' },
    ],
  },
  {
    name: 'untyped global writes',
    initial: {
      'types.php': '<?php class One { function go(){} public static function make(){} }',
      'caller.php': "<?php function caller(){global $thing; $thing->go(); $GLOBALS['other']->go();}",
    },
    edits: [
      { 'init.php': '<?php function init(){global $thing; $thing=One::make();}' },
      { 'more.php': "<?php function more(){$GLOBALS['other']=$x;}" },
      { 'init.php': '<?php function init(){global $thing;}' },
      { 'more.php': '' },
    ],
  },
  {
    name: 'JS barrel target replacement',
    initial: {
      'lib.js': 'export function run(){return 1;}',
      'barrel.js': "export { run } from './lib.js';",
      'caller.ts': "import {run} from './barrel.js'; export function caller(){return run();}",
    },
    edits: [
      {
        'lib.js': 'export function replacement(){return 2;}',
        'barrel.js': "export {replacement as run} from './lib.js';",
      },
    ],
  },
  {
    name: 'Python import and duplicate name',
    initial: {
      'lib.py': 'def run():\n    return 1\n',
      'caller.py': 'from lib import run\ndef caller():\n    return run()\n',
    },
    edits: [{ 'other.py': 'def run():\n    return 2\n' }, { 'lib.py': 'def run():\n    return 3\n' }],
  },
  {
    name: 'shared hook registration and callback ambiguity',
    initial: {
      'a.php': "<?php function handler(){} add_action('event','handler');",
      'b.php': "<?php function fire(){do_action('event');}",
    },
    edits: [{ 'c.php': '<?php function handler(){}' }, { 'a.php': '<?php function handler(){}' }],
  },
  {
    name: 'type lookup changes propagate to return-type callers',
    initial: {
      'types.php': '<?php class One { function go(){} } class Other { function go(){} }',
      'lib.php': '<?php function make(): One {return new One();}',
      'caller.php': '<?php function caller(){make()->go();}',
    },
    edits: [{ 'extra.php': '<?php class One {}' }],
  },
  {
    name: 'parsed source becomes generated',
    initial: {
      'lib.js': 'export function run(){return 1;}',
      'caller.js': "import {run} from './lib.js'; export function caller(){return run();}",
    },
    edits: [{ 'lib.js': 'var bundle=' + JSON.stringify('x'.repeat(6000)) + ';' }],
  },
];
for (const fixture of cases)
  test(`incremental bytes equal fresh: ${fixture.name}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'saguri-delta-'));
    let tree = { ...fixture.initial };
    try {
      writeTree(root, tree);
      await ingest(root, flags);
      for (const edit of fixture.edits) {
        for (const [path, source] of Object.entries(edit)) {
          if (source === '') {
            delete tree[path];
            rmSync(join(root, path));
          } else {
            tree[path] = source;
            writeTree(root, { [path]: source });
          }
        }
        const report = await ingest(root, flags);
        assert.ok('resolution' in report);
        if (fixture.name === 'new unrelated declaration and body edit')
          assert.equal(report.resolution?.filesResolved, 1);
        const fresh = mkdtempSync(join(tmpdir(), 'saguri-delta-fresh-'));
        try {
          writeTree(fresh, tree);
          await ingest(fresh, flags);
          canonical(root);
          canonical(fresh);
          if (!graph(root).equals(graph(fresh))) {
            const a = snapshot(root),
              b = snapshot(fresh);
            const different = Object.keys(a).filter(
              (table) => JSON.stringify(a[table]) !== JSON.stringify(b[table]),
            );
            assert.deepEqual(
              Object.fromEntries(different.map((table) => [table, a[table]])),
              Object.fromEntries(different.map((table) => [table, b[table]])),
            );
          }
          assert.ok(
            graph(root).equals(graph(fresh)),
            `${fixture.name}: incremental graph differs from a fresh graph`,
          );
        } finally {
          rmSync(fresh, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test('awaited framework transaction rolls back writes made after await', async () => {
  const db = GraphDb.open({ path: ':memory:' });
  try {
    await assert.rejects(
      db.transactionAsync(async () => {
        db.setMeta('before', 'x');
        await Promise.resolve();
        db.setMeta('after', 'x');
        throw new Error('pass failed');
      }),
      /pass failed/,
    );
    assert.equal(db.getMeta('before'), null);
    assert.equal(db.getMeta('after'), null);
    await db.transactionAsync(async () => {
      await Promise.resolve();
      db.setMeta('complete', 'x');
    });
    assert.equal(db.getMeta('complete'), 'x');
  } finally {
    db.close();
  }
});
