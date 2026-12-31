import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphDb } from '@saguri/core';
import { ingest } from './pipeline.ts';

test('hand-labelled module, interop and return-chain sites have no wrong trusted targets or misses', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-labelled-'));
  const corpus = new URL('../../resolve/ground-truth/accuracy/', import.meta.url);
  const expected = JSON.parse(readFileSync(new URL('expected.json', corpus), 'utf8')).cases as Record<
    string,
    { name: string; expect: { path: string; name: string } | null }
  >;
  let db: GraphDb | undefined;
  try {
    cpSync(new URL('fixtures/', corpus), root, { recursive: true });
    await ingest(
      root,
      new Map([
        ['no-parallel', true],
        ['no-clusters', true],
      ]),
    );
    db = GraphDb.open({ root, readonly: true });
    const get = db.db.prepare(
      'SELECT r.confidence,t.path,s.name FROM refs r JOIN files f ON f.id=r.file_id LEFT JOIN symbols s ON s.id=r.resolved_symbol LEFT JOIN files t ON t.id=s.file_id WHERE f.path=? AND r.line=? AND r.name=?',
    );
    let sites = 0;
    for (const path of readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((path) =>
      /\.(php|py|js|ts)$/.test(path),
    )) {
      const lines = readFileSync(join(root, path), 'utf8').split('\n');
      for (let line = 0; line < lines.length; line++) {
        const id = /case:(\w+)/.exec(lines[line]!)?.[1];
        if (!id) continue;
        const label = expected[id]!;
        const rows = get.all(path, line + 1, label.name) as {
          confidence: number;
          path: string | null;
          name: string | null;
        }[];
        assert.equal(rows.length, 1, `missing or ambiguous labelled site ${id}`);
        const actual = rows[0]!;
        const trusted =
          actual.confidence >= 0.5 && actual.path ? { path: actual.path, name: actual.name } : null;
        assert.deepEqual(trusted, label.expect, id);
        sites++;
      }
    }
    assert.equal(sites, Object.keys(expected).length);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
