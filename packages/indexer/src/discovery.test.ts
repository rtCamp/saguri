import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { GraphDb } from '@saguri/core';
import { buildRegistry } from '@saguri/registry/packs';
import type { ProvenanceRule } from '@saguri/registry';
import { discover } from './discovery.ts';
import { index } from './index.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(files: Record<string, string>, git = false) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-discovery-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  if (git) {
    for (const args of [
      ['init', '-q'],
      ['add', '.'],
      ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'f'],
    ]) {
      const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    }
  }
  return root;
}

const files = {
  '.gitignore': 'vendor/\n',
  'plugin.php': '<?php function own(){}',
  'vendor/acme/lib/src/Base.php': '<?php class Base {}',
  'vendor/acme/lib/node_modules/x/index.js': 'export function x(){}',
  'vendor/other/pkg/Other.php': '<?php class Other {}',
  'build/out.php': '<?php function built(){}',
};
const ext = ['.php', '.js'];
const write = (root: string, path: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), '<?php');
};

for (const git of [true, false]) {
  test(`skipped directories stay skipped without an explicit opt-in (git=${git})`, () => {
    const root = fixture(files, git);
    assert.deepEqual(discover({ root, extensions: ext }).paths, ['plugin.php']);
    // A rule that does not name the skipped directory changes nothing.
    assert.deepEqual(discover({ root, extensions: ext, include: ['**'] }).paths, ['plugin.php']);
  });

  test(`a rule naming vendor/<pkg> opts that package in, even when gitignored (git=${git})`, () => {
    const root = fixture(files, git);
    const found = discover({ root, extensions: ext, include: ['vendor/acme/**'] });
    // Nested node_modules is not named by the rule, so it stays out.
    assert.deepEqual(found.paths, ['plugin.php', 'vendor/acme/lib/src/Base.php']);
    assert.deepEqual(discover({ root, extensions: ext, include: ['**/vendor/**'] }).paths, [
      'plugin.php',
      'vendor/acme/lib/src/Base.php',
      'vendor/other/pkg/Other.php',
    ]);
    assert.deepEqual(discover({ root, extensions: ext, include: ['build/**'] }).paths, [
      'build/out.php',
      'plugin.php',
    ]);
  });
}

test('wildcard segments that spell part of a name opt in; bare * and ** do not enter skipped directories', () => {
  const root = fixture({ ...files, 'vendor/acme/build/B.php': '<?php' });
  assert.deepEqual(discover({ root, extensions: ext, include: ['vend*/acme/**'] }).paths, [
    'plugin.php',
    'vendor/acme/lib/src/Base.php',
  ]);
  assert.deepEqual(discover({ root, extensions: ext, include: ['*/acme/**', '**/*.php'] }).paths, [
    'plugin.php',
  ]);
  // A nested skipped directory needs its own named rule.
  assert.deepEqual(
    discover({ root, extensions: ext, include: ['vendor/acme/**', 'vendor/acme/build/**'] }).paths,
    ['plugin.php', 'vendor/acme/build/B.php', 'vendor/acme/lib/src/Base.php'],
  );
});

test('opt-in agrees with the full-path glob: embedded ** crosses directories, trailing /** needs a child', () => {
  const root = fixture({ 'a.php': '<?php', 'vendor/acme/B.php': '<?php', 'vendor/Only.php': '<?php' });
  assert.deepEqual(discover({ root, extensions: ['.php'], include: ['vendor/**.php'] }).paths, [
    'a.php',
    'vendor/Only.php',
    'vendor/acme/B.php',
  ]);
  assert.deepEqual(discover({ root, extensions: ['.php'], include: ['vendor/Only.php/**'] }).paths, [
    'a.php',
  ]);
  assert.deepEqual(discover({ root, extensions: ['.php'], include: ['vendor/*/B.php'] }).paths, [
    'a.php',
    'vendor/acme/B.php',
  ]);
  assert.deepEqual(discover({ root, extensions: ['.php'], include: ['vend**/acme/**'] }).paths, [
    'a.php',
    'vendor/acme/B.php',
  ]);
});

test('a literal segment after an embedded ** can still name a nested skipped directory', () => {
  const root = fixture({
    'a.php': '<?php',
    'vendor/lib/src/build/B.php': '<?php',
    'vendor/lib/src/node_modules/N.php': '<?php',
  });
  assert.deepEqual(discover({ root, extensions: ['.php'], include: ['vendor/lib**/build/**'] }).paths, [
    'a.php',
    'vendor/lib/src/build/B.php',
  ]);
  // `vendor**` reaches node_modules only through `**`, which never names it.
  assert.deepEqual(discover({ root, extensions: ['.php'], include: ['vendor**'] }).paths, ['a.php']);
});

test('opt-in matches the classifier glob token for token', () => {
  const root = fixture({
    'a.php': '<?php',
    'vendor/acme/A.php': '<?php',
    'vendor/acme/node_modules/other/C.php': '<?php',
    '\u{1F600}/vendor/B.php': '<?php',
  });
  const paths = (include: string[]) => discover({ root, extensions: ['.php'], include }).paths;
  // `**/` may only finish after a `/`, so the `o` inside node_modules does not name it.
  assert.deepEqual(paths(['vendor/acme/**/o*/**']), ['a.php']);
  // `***/` is `*` then `**/`, as in the regex.
  assert.deepEqual(paths(['***/vendor/**']), ['a.php', 'vendor/acme/A.php', '\u{1F600}/vendor/B.php']);
  // Names are matched by UTF-16 code unit, as the regex does.
  assert.deepEqual(paths(['\u{1F600}/vendor/**']), ['a.php', '\u{1F600}/vendor/B.php']);
  // One alignment must both name the skipped directory and match the file.
  write(root, 'vendor/vendor.php');
  write(root, 'vendor/ndor.php');
  assert.deepEqual(paths(['**/ve**/ndor.php']), ['a.php', 'vendor/ndor.php']);
  // `**` stops at line terminators, as the regex's `.*` does.
  write(root, 'vendor/v\n/A.php');
  assert.deepEqual(paths(['**/v*/**/A.php', '**/v*/**A.php']), ['a.php', 'vendor/acme/A.php']);
  // `?` is a literal character.
  assert.deepEqual(paths(['vendors?/acme/**']), ['a.php']);
});

test('several opt-in rules give the union of their single-rule results, in rule order under truncation', () => {
  const root = fixture({
    ...files,
    'vendor/acme/build/B.php': '<?php',
    'node_modules/n/N.js': 'x',
    'src/vendor/s/S.php': '<?php',
  });
  const rules = ['vendor/other/**', '**/vendor/**', 'vendor/acme/build/**', 'node_modules/**', 'src/**'];
  const paths = (include: string[], limit?: number) =>
    discover({ root, extensions: ext, include, ...(limit ? { limit } : {}) }).paths;
  const union = [...new Set(rules.flatMap((rule) => paths([rule])))].sort();
  assert.deepEqual(paths(rules), union);
  assert.deepEqual(union, [
    'node_modules/n/N.js',
    'plugin.php',
    'src/vendor/s/S.php',
    'vendor/acme/build/B.php',
    'vendor/acme/lib/src/Base.php',
    'vendor/other/pkg/Other.php',
  ]);
  // The cap applies in candidate order: normal discovery, then each rule's files
  // in rule order -- so the first rule's file survives, not the first one walked.
  const capped = discover({
    root,
    extensions: ext,
    include: ['vendor/other/**', 'vendor/acme/**'],
    limit: 2,
  });
  assert.deepEqual(capped.paths, ['plugin.php', 'vendor/other/pkg/Other.php']);
  assert.equal(capped.truncated, true);
  assert.deepEqual(paths(['vendor/acme/**', 'vendor/other/**'], 2), [
    'plugin.php',
    'vendor/acme/lib/src/Base.php',
  ]);
});

test('opt-in never follows symlinks, at the prefix or below it', () => {
  const outside = fixture({ 'src/Leak.php': '<?php class Leak {}' });
  const root = fixture({ 'a.php': '<?php', 'vendor/acme/Ok.php': '<?php' });
  symlinkSync(outside, join(root, 'vendor/link'));
  symlinkSync(outside, join(root, 'vendor/acme/inner'));
  assert.deepEqual(
    discover({ root, extensions: ['.php'], include: ['vendor/link/src/**', 'vendor/**'] }).paths,
    ['a.php', 'vendor/acme/Ok.php'],
  );
});

test('.git and .saguri can never be opted in', () => {
  const root = fixture({ '.saguri/x.php': '<?php', 'a.php': '<?php' });
  assert.deepEqual(discover({ root, extensions: ['.php'], include: ['.saguri/**', '.git/**'] }).paths, [
    'a.php',
  ]);
});

test('a .saguri.json rule with index:true indexes vendor code as its declared provenance', async () => {
  const root = fixture(
    {
      ...files,
      '.saguri.json': JSON.stringify({
        provenance: [{ pattern: 'vendor/acme/**', provenance: 'third_party', index: true }],
      }),
    },
    true,
  );
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    await index({ root, db, registry: buildRegistry() });
    const rows = db.db.prepare('SELECT path, provenance FROM files ORDER BY path').all();
    assert.deepEqual(rows, [
      { path: 'plugin.php', provenance: 'first_party' },
      { path: 'vendor/acme/lib/src/Base.php', provenance: 'third_party' },
    ]);
    assert.ok(db.db.prepare("SELECT id FROM symbols WHERE name='Base'").get());
  } finally {
    db.close();
  }
});

test('toggling index:true on an unchanged file moves it between auxiliary and source, as a fresh index would', async () => {
  // **/hooks.py is a Frappe auxiliary pattern; build/** opts it in as source only with index:true.
  const root = fixture({
    'app.py': 'def own():\n    pass\n',
    'build/hooks.py': 'def built_hook():\n    pass\n',
  });
  const auxiliary: ProvenanceRule[] = [{ pattern: 'build/**', provenance: 'first_party' }];
  const source: ProvenanceRule[] = [{ pattern: 'build/**', provenance: 'first_party', index: true }];
  const state = (db: GraphDb) => ({
    files: db.db.prepare('SELECT path, lang, provenance, content_hash FROM files ORDER BY path').all(),
    symbols: db.db
      .prepare(
        'SELECT f.path, s.qname FROM symbols s JOIN files f ON f.id=s.file_id ORDER BY f.path, s.qname',
      )
      .all(),
  });
  const fresh = async (provenanceRules: ProvenanceRule[]) => {
    const db = GraphDb.open({ path: ':memory:', root });
    try {
      await index({ root, db, registry: buildRegistry(), provenanceRules });
      return state(db);
    } finally {
      db.close();
    }
  };
  const asAuxiliary = await fresh(auxiliary),
    asSource = await fresh(source);
  assert.ok(asSource.symbols.some((row) => (row as { qname: string }).qname.endsWith('built_hook')));
  assert.ok(!asAuxiliary.symbols.some((row) => (row as { qname: string }).qname.endsWith('built_hook')));

  const db = GraphDb.open({ path: ':memory:', root });
  try {
    await index({ root, db, registry: buildRegistry(), provenanceRules: auxiliary });
    const opted = await index({ root, db, registry: buildRegistry(), provenanceRules: source });
    assert.deepEqual(state(db), asSource);
    assert.ok(opted.changedPaths.includes('build/hooks.py'));
    const reverted = await index({ root, db, registry: buildRegistry(), provenanceRules: auxiliary });
    assert.deepEqual(state(db), asAuxiliary);
    assert.ok(reverted.changedPaths.includes('build/hooks.py'));
  } finally {
    db.close();
  }
});
