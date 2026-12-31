import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve, type PlatformDeclarations } from '@saguri/resolve';
import { updateFlows } from './index.ts';

const host: PlatformDeclarations = {
  id: 'host',
  label: 'Host',
  language: 'php',
  version: '1',
  markers: ['host_hook'],
  declarations: () =>
    new Map([
      ['host_hook', 'function'],
      ['host_escape', 'function'],
    ]),
};
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("flows hold this repository's own code: platform leaves neither join them nor force a recompute", async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-flow-platform-'));
  dirs.push(root);
  writeFileSync(
    join(root, 'plugin.php'),
    `<?php host_hook( 'init', 'boot' ); function boot() { return host_escape( helper() ); } function helper() { return 1; }`,
  );
  writeFileSync(join(root, 'other.php'), `<?php function unused() { return 2; }`);
  const db = GraphDb.open({ path: ':memory:', root });
  await index({ root, db, registry: buildRegistry() });
  resolve({ db, platforms: [host] });
  assert.ok(db.db.prepare("SELECT 1 FROM edges WHERE type='platform'").get(), 'fixture has a platform edge');
  const boot = (db.db.prepare("SELECT id FROM symbols WHERE qname='boot'").get() as { id: string }).id;
  db.db.run("INSERT INTO entry_points VALUES(?, 'exported')", [boot]);
  assert.equal(updateFlows(db).recomputed, 1);
  const steps = (db.db.prepare('SELECT node_id FROM flow_steps').all() as { node_id: string }[]).map(
    (row) => row.node_id,
  );
  assert.equal(
    steps.some((id) => id.startsWith('platform:')),
    false,
  );
  assert.equal(steps.length, 2);
  // An edit elsewhere leaves the flow as it was.
  assert.equal(updateFlows(db, ['other.php']).recomputed, 0);
});
