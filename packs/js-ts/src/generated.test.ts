import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GraphDb } from '@saguri/core';
import { buildRegistry } from '@saguri/registry/packs';
import { index } from '@saguri/indexer';
import { documentationAssets } from './generated.ts';
const generated =
  '<script defer src="assets/main.js"></script><script async src="assets/search.js" id="tsd-search-script"></script><p class="tsd-generator">Generated using <a href="https://typedoc.org/" target="_blank">TypeDoc</a></p>';
test('generated documentation needs renderer evidence; ordinary docs code remains source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-docs-'));
  const db = GraphDb.open({ root, path: ':memory:' });
  try {
    mkdirSync(join(root, 'docs/assets'), { recursive: true });
    writeFileSync(join(root, 'docs/index.html'), 'Handwritten docs');
    writeFileSync(join(root, 'docs/assets/main.js'), 'export function renderer(){return 1;}');
    writeFileSync(join(root, 'docs/assets/custom.js'), 'export function custom(){return 1;}');
    assert.deepEqual(documentationAssets(root), []);
    let report = await index({ root, db, registry: buildRegistry() });
    assert.equal(report.parsed, 2);
    writeFileSync(join(root, 'docs/index.html'), generated);
    report = await index({ root, db, registry: buildRegistry() });
    assert.deepEqual(report.generated, ['docs/assets/main.js']);
    assert.ok(db.db.prepare("SELECT id FROM symbols WHERE name='custom'").get());
    assert.equal(db.db.prepare("SELECT id FROM symbols WHERE name='renderer'").get(), null);
    writeFileSync(join(root, 'docs/index.html'), 'Handwritten docs again');
    report = await index({ root, db, registry: buildRegistry() });
    assert.equal(report.parsed, 1);
    assert.equal(report.unchanged, 1);
    assert.deepEqual(report.generated, []);
    assert.ok(db.db.prepare("SELECT id FROM symbols WHERE name='renderer'").get());
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
