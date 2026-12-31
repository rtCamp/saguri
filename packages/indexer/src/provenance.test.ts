import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { GraphDb } from '@saguri/core';
import { buildRegistry } from '@saguri/registry/packs';
import { index, effectiveProvenanceRules, provenanceClassifier } from './index.ts';
import {
  indexingClassifier,
  legacyProvenanceRulesSignature,
  provenanceRulesSignature,
} from './provenance.ts';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sgr-ownership-'));
  roots.push(root);
  return root;
}
test('ordered config and typed overrides respect both WP layouts and nested libraries', () => {
  const root = fixture(),
    registry = buildRegistry();
  writeFileSync(
    join(root, '.saguri.json'),
    JSON.stringify({
      provenance: [
        { pattern: '**/plugins/**', provenance: 'third_party' },
        { pattern: '**/plugins/client/**', provenance: 'first_party' },
      ],
    }),
  );
  const classify = provenanceClassifier(effectiveProvenanceRules(root, registry));
  assert.equal(classify('plugins/yoast/main.php'), 'third_party');
  assert.equal(classify('wp-content/plugins/yoast/main.php'), 'third_party');
  assert.equal(classify('wp-content/plugins/client/main.php'), 'first_party');
  const defaults = provenanceClassifier(registry.provenanceRules(root));
  assert.equal(defaults('wp-content/plugins/client/assets/libs/jquery.js'), 'third_party');
  assert.equal(defaults('wp-content/themes/client/build/main.js'), 'generated');
  const override = provenanceClassifier(
    effectiveProvenanceRules(root, registry, [
      { pattern: '**/plugins/client/**', provenance: 'third_party' },
    ]),
  );
  assert.equal(override('plugins/client/main.php'), 'third_party');
});
test('invalid ownership config fails clearly', () => {
  const root = fixture(),
    registry = buildRegistry();
  writeFileSync(join(root, '.saguri.json'), '{');
  assert.throws(() => effectiveProvenanceRules(root, registry), /saguri.json/);
  writeFileSync(
    join(root, '.saguri.json'),
    JSON.stringify({ provenance: [{ pattern: '../outside/**', provenance: 'mine' }] }),
  );
  assert.throws(() => effectiveProvenanceRules(root, registry), /invalid provenance/);
});
test('index flags are validated and the last matching rule owns the complete decision', () => {
  const root = fixture(),
    registry = buildRegistry();
  const rules = [
    { pattern: 'plugins/**', provenance: 'third_party', index: false },
    { pattern: 'plugins/client/**', provenance: 'first_party' },
  ] as const;
  const classify = indexingClassifier(rules);
  assert.equal(classify('plugins/vendor/main.php').index, false);
  assert.equal(classify('plugins/client/main.php').index, true);
  assert.notEqual(
    provenanceRulesSignature(rules),
    provenanceRulesSignature([{ ...rules[0], index: true }, rules[1]]),
  );
  writeFileSync(
    join(root, '.saguri.json'),
    JSON.stringify({ provenance: [{ ...rules[0], index: 'false' }] }),
  );
  assert.throws(() => effectiveProvenanceRules(root, registry), /invalid provenance/);
  writeFileSync(join(root, '.saguri.json'), '{}');
  assert.throws(
    () =>
      effectiveProvenanceRules(root, registry, [
        { ...rules[0], index: null } as unknown as (typeof rules)[0],
      ]),
    /invalid provenance/,
  );
});
test('ownership-only incremental updates classification without reparsing unchanged source', async () => {
  const root = fixture(),
    registry = buildRegistry(),
    path = 'plugins/bundled/main.php';
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), '<?php function bundled_handler() {}');
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    await index({ root, db, registry });
    writeFileSync(
      join(root, '.saguri.json'),
      JSON.stringify({ provenance: [{ pattern: 'plugins/bundled/**', provenance: 'third_party' }] }),
    );
    const report = await index({ root, db, registry });
    assert.equal(report.parsed, 0);
    assert.equal(report.unchanged, 1);
    assert.deepEqual(report.changedPaths, [path]);
    assert.equal(
      (db.db.prepare('SELECT provenance FROM files WHERE path=?').get(path) as { provenance: string })
        .provenance,
      'third_party',
    );
    assert.equal(db.getMeta('clusters_stale'), 'true');
    assert.equal((await index({ root, db, registry })).parsed, 0);
  } finally {
    db.close();
  }
});
test('test code has its own provenance across the supported languages, below vendoring and generated rules', () => {
  const root = fixture(),
    registry = buildRegistry();
  const classify = provenanceClassifier(effectiveProvenanceRules(root, registry));
  for (const path of [
    'tests/php/inc/Core/FeaturesTest.php',
    'test/unit.js',
    'src/__tests__/app.ts',
    'spec/models/user_spec.rb',
    'inc/Helpers/UtilTest.php',
    'src/app.test.ts',
    'src/app.test.tsx',
    'assets/src/js/menu.spec.js',
    'app/test_models.py',
    'app/models_test.py',
    'conftest.py',
    'polls/tests.py',
    'pkg/test.py',
    'Tests/Fixtures/FixturePlugin.php',
    'src/Test/Helper.php',
    'pkg/tests/fixtures/data.py',
  ])
    assert.equal(classify(path), 'test', path);
  for (const path of [
    'src/contest.php',
    'inc/Testing/Runner.php',
    'src/attestation.ts',
    'lib/latest.py',
    'inc/Helpers/Util.php',
    'src/testimonial.js',
    'inc/TestimonialBlock.php',
  ])
    assert.equal(classify(path), 'first_party', path);
  // A vendored library's own tests are still somebody else's code.
  assert.equal(classify('vendor/acme/lib/tests/ClientTest.php'), 'third_party');
  assert.equal(classify('assets/src/libs/swiper/__tests__/core.test.js'), 'third_party');
  // Generated output is generated even when a test harness produced it.
  assert.equal(classify('build/tests/bundle.test.js'), 'generated');
});
test('a checked-in rule can still claim tests as first-party code', () => {
  const root = fixture(),
    registry = buildRegistry();
  writeFileSync(
    join(root, '.saguri.json'),
    JSON.stringify({ provenance: [{ pattern: 'tests/**', provenance: 'first_party' }] }),
  );
  const classify = provenanceClassifier(effectiveProvenanceRules(root, registry));
  assert.equal(classify('tests/php/FeaturesTest.php'), 'first_party');
  assert.equal(classify('inc/UtilTest.php'), 'test');
  writeFileSync(
    join(root, '.saguri.json'),
    JSON.stringify({ provenance: [{ pattern: 'fixtures/**', provenance: 'test' }] }),
  );
  assert.equal(provenanceClassifier(effectiveProvenanceRules(root, registry))('fixtures/a.php'), 'test');
});
test('an index classified before tests had a provenance is reclassified without reparsing', async () => {
  const root = fixture(),
    registry = buildRegistry();
  for (const [path, source] of [
    ['inc/Util.php', '<?php function is_feature_enabled() {}'],
    ['tests/UtilTest.php', '<?php function test_is_feature_enabled() { is_feature_enabled(); }'],
  ] as [string, string][]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    const first = await index({ root, db, registry });
    assert.equal(first.provenance.test, 1);
    assert.equal(first.provenance.first_party, 1);
    // What an index written by an earlier release looks like: everything first-party, older ownership stamp.
    db.db.run("UPDATE files SET provenance='first_party'");
    db.setMeta('provenance_signature', 'before-test-provenance');
    const report = await index({ root, db, registry });
    assert.equal(report.parsed, 0);
    assert.deepEqual(report.changedPaths, ['tests/UtilTest.php']);
    assert.equal(
      (
        db.db.prepare('SELECT provenance FROM files WHERE path=?').get('tests/UtilTest.php') as {
          provenance: string;
        }
      ).provenance,
      'test',
    );
    assert.equal(
      (
        db.db.prepare('SELECT provenance FROM files WHERE path=?').get('inc/Util.php') as {
          provenance: string;
        }
      ).provenance,
      'first_party',
    );
  } finally {
    db.close();
  }
});
test('a store stamped before `?` became literal reclassifies once, without reparsing', async () => {
  // Under the old matcher `x?y` meant "optional x, then y", so this rule claimed plugins/y/.
  const root = fixture(),
    registry = buildRegistry(),
    path = 'plugins/y/main.php';
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), '<?php function y_handler() {}');
  writeFileSync(
    join(root, '.saguri.json'),
    JSON.stringify({ provenance: [{ pattern: 'plugins/x?y/**', provenance: 'third_party' }] }),
  );
  const rules = effectiveProvenanceRules(root, registry);
  assert.equal(provenanceClassifier(rules)(path), 'first_party');
  assert.notEqual(provenanceRulesSignature(rules), legacyProvenanceRulesSignature(rules));
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    await index({ root, db, registry });
    // What the old build left behind: the old answer, stamped with the old signature.
    db.db.run("UPDATE files SET provenance='third_party' WHERE path=?", [path]);
    db.setMeta('provenance_signature', legacyProvenanceRulesSignature(rules));
    const report = await index({ root, db, registry });
    assert.equal(report.parsed, 0);
    assert.deepEqual(report.changedPaths, [path]);
    assert.equal(
      (db.db.prepare('SELECT provenance FROM files WHERE path=?').get(path) as { provenance: string })
        .provenance,
      'first_party',
    );
    assert.equal(db.getMeta('provenance_signature'), provenanceRulesSignature(rules));
    assert.deepEqual((await index({ root, db, registry })).changedPaths, []);
  } finally {
    db.close();
  }
});
