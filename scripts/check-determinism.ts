import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { GraphDb } from '@saguri/core';
import { ingest } from '../packages/cli/src/pipeline.ts';

const root = mkdtempSync(join(tmpdir(), 'saguri-determinism-'));
const roots = [root];
const original = 'export function first() { return second(); }';
const flags = new Map<string, string | true>([
  ['no-parallel', true],
  ['canonical', true],
]);
const tables = [
  'files',
  'scopes',
  'symbols',
  'bindings',
  'refs',
  'edges',
  'meta',
  'flows',
  'flow_steps',
  'clusters',
  'cluster_members',
];
const snapshot = () => {
  const db = GraphDb.open({ root, readonly: true });
  try {
    return Object.fromEntries(
      tables.map((table) => [table, db.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
    );
  } finally {
    db.close();
  }
};
const bytes = () => readFileSync(join(root, '.saguri', 'graph.sqlite'));
try {
  writeFileSync(join(root, 'a.js'), original);
  writeFileSync(join(root, 'b.js'), 'export function second() { return 1; }');
  await ingest(root, flags);
  const fresh = snapshot(),
    freshBytes = bytes();
  writeFileSync(join(root, 'a.js'), original + '\n// edit\n');
  await ingest(root, flags);
  writeFileSync(join(root, 'a.js'), original);
  await ingest(root, flags);
  const incremental = snapshot(),
    incrementalBytes = bytes();
  const differing = tables.filter(
    (table) => JSON.stringify(fresh[table]) !== JSON.stringify(incremental[table]),
  );
  const subset = mkdtempSync(join(tmpdir(), 'saguri-subset-'));
  roots.push(subset);
  writeFileSync(join(subset, 'a.js'), original);
  await ingest(subset, flags);
  rmSync(join(root, 'b.js'));
  await ingest(root, flags);
  const histories = [subset, root].map((path) => {
    const db = GraphDb.open({ root: path, readonly: true });
    try {
      return db.db.prepare('SELECT id,kind FROM clusters ORDER BY id').all();
    } finally {
      db.close();
    }
  });
  console.log(
    JSON.stringify(
      {
        byte_identical: freshBytes.equals(incrementalBytes),
        sizes: [freshBytes.length, incrementalBytes.length],
        sha256: [freshBytes, incrementalBytes].map((value) =>
          createHash('sha256').update(value).digest('hex'),
        ),
        differing_tables: differing,
        history_dependent_cluster_ids: JSON.stringify(histories[0]) !== JSON.stringify(histories[1]),
        cluster_ids: histories,
      },
      null,
      2,
    ),
  );
  assert.ok(
    freshBytes.equals(incrementalBytes),
    'Invariant 3: fresh and edit-and-revert databases must be byte-identical',
  );
} finally {
  for (const path of roots) rmSync(path, { recursive: true, force: true });
}
