import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { GraphDb, publishCanonical } from '@saguri/core';
import { discover } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { ingest } from '../packages/cli/src/pipeline.ts';

const [input, ...edits] = process.argv.slice(2);
if (!input || !edits.length)
  throw new Error('usage: node scripts/check-incremental.ts <repo> <relative-file>...');
const source = resolve(input);
const registry = buildRegistry();
const found = discover({
  root: source,
  extensions: registry.extensions(),
  extraPatterns: registry.fileReaderPatterns(),
});
assert.equal(found.truncated, false);
const files = [...new Set([...found.paths, ...found.auxiliary])];
for (const edit of edits) assert.ok(found.paths.includes(edit), `not a discovered source file: ${edit}`);
const scratch = mkdtempSync(join(tmpdir(), 'saguri-equivalence-'));
const incremental = join(scratch, 'incremental'),
  fresh = join(scratch, 'fresh');
const flags = new Map<string, string | true>([
  ['no-clusters', true],
  ['workers', '8'],
]);
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const copy = (from: string, to: string) => {
  for (const path of files) {
    const dest = join(to, path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(from, path), dest);
  }
};
const canonical = (root: string) => {
  const db = GraphDb.open({ root, local: true });
  db.setMeta('storage_format', 'canonical');
  publishCanonical(db);
  return readFileSync(join(root, '.saguri/graph.sqlite'));
};
const tables = (root: string) => {
  const db = GraphDb.open({ root, local: true, readonly: true });
  try {
    const names = db.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'symbol_fts%' ORDER BY name",
      )
      .all() as { name: string }[];
    return Object.fromEntries(
      names.map(({ name }) => [
        name,
        hash(JSON.stringify(db.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all())),
      ]),
    );
  } finally {
    db.close();
  }
};
try {
  process.env.SAGURI_CACHE_DIR = join(scratch, 'cache');
  copy(source, incremental);
  await ingest(incremental, flags);
  for (const [ordinal, path] of edits.entries()) {
    const marker = `saguri_equivalence_probe_${ordinal}`;
    const probe = path.endsWith('.py')
      ? `\ndef ${marker}():\n    return 42\n`
      : `\nfunction ${marker}() { return 42; }\n`;
    writeFileSync(join(incremental, path), readFileSync(join(incremental, path), 'utf8') + probe);
  }
  const report = await ingest(incremental, flags);
  copy(incremental, fresh);
  await ingest(fresh, flags);
  const left = canonical(incremental),
    right = canonical(fresh);
  const a = tables(incremental),
    b = tables(fresh);
  const differing = Object.keys(a).filter((name) => a[name] !== b[name]);
  console.log(
    JSON.stringify(
      {
        source,
        edits,
        byte_identical: left.equals(right),
        differing_tables: differing,
        sha256: [hash(left), hash(right)],
        bytes: [left.length, right.length],
        resolution: 'resolution' in report ? report.resolution : null,
      },
      null,
      2,
    ),
  );
  assert.ok(left.equals(right), 'incremental graph differs from a fresh graph');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
