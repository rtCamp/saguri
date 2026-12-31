import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateLabels } from '../../../scripts/evaluate-flow-families.ts';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { GraphDb } from '@saguri/core';
import { clusterGraph } from './index.ts';

test('label evaluation distinguishes precision loss from recall loss', () => {
  const labels = [
    { id: 'a', family: 'left' },
    { id: 'b', family: 'left' },
    { id: 'c', family: 'right' },
    { id: 'd', family: 'right' },
  ];
  const result = evaluateLabels(
    labels,
    new Map([
      ['a', 'one'],
      ['b', 'one'],
      ['c', 'one'],
      ['d', 'two'],
    ]),
  );
  assert.equal(result.true_positive, 1);
  assert.equal(result.false_positive, 2);
  assert.equal(result.false_negative, 1);
  assert.equal(result.precision, 1 / 3);
  assert.equal(result.recall, 1 / 2);
  assert.equal(result.f1, 0.4);
});
test('label evaluation rejects incomplete or duplicated labels and preserves undefined ratios', () => {
  assert.throws(
    () =>
      evaluateLabels(
        [
          { id: 'a', family: null },
          { id: 'b', family: 'one' },
        ],
        new Map(),
      ),
    /label every/,
  );
  assert.throws(
    () =>
      evaluateLabels(
        [
          { id: 'a', family: 'one' },
          { id: 'a', family: 'one' },
        ],
        new Map(),
      ),
    /duplicate/,
  );
  const result = evaluateLabels(
    [
      { id: 'a', family: 'one' },
      { id: 'b', family: 'two' },
    ],
    new Map(),
  );
  assert.equal(result.precision, null);
  assert.equal(result.recall, null);
  assert.equal(result.unclustered_flows, 2);
});

test('evaluation CLI freezes graph evidence while allowing cluster-only changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-evaluation-')),
    path = join(root, 'labels.json');
  const db = GraphDb.open({ root });
  const run = (command: string) =>
    spawnSync(process.execPath, ['scripts/evaluate-flow-families.ts', command, root, path, '2'], {
      encoding: 'utf8',
    });
  try {
    db.db.run(
      "INSERT INTO files(id,path,lang,content_hash,size,indexed_at) VALUES(1,'app.ts','synthetic','h',0,0)",
    );
    for (const id of ['one', 'two'])
      db.db.run(
        "INSERT INTO symbols(id,file_id,kind,name,qname,lang,line_start,line_end,col_start,col_end,off_start,off_end) VALUES(?,1,'function',?,?,'synthetic',1,1,0,0,0,0)",
        [id, id, id],
      );
    for (const id of ['a', 'b']) {
      db.db.run('INSERT INTO flows VALUES(?,?,?,?)', [id, 'one', 'http', 'h']);
      for (const symbol of ['one', 'two']) db.db.run('INSERT INTO flow_steps VALUES(?,?,0,1)', [id, symbol]);
    }
    clusterGraph(db);
    assert.equal(run('prepare').status, 0);
    const labels = JSON.parse(readFileSync(path, 'utf8')) as { flows: { family: string | null }[] };
    assert.ok(labels.flows.every((flow) => flow.family === null));
    assert.notEqual(run('evaluate').status, 0);
    labels.flows.forEach((flow) => (flow.family = 'reviewed'));
    writeFileSync(path, JSON.stringify(labels));
    const first = run('evaluate');
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).recall, 1);
    clusterGraph(db, { maxFlows: 1 });
    const changed = run('evaluate');
    assert.equal(changed.status, 0, changed.stderr);
    assert.equal(JSON.parse(changed.stdout).recall, 0);
    db.db.run("UPDATE files SET provenance='third_party'");
    const mismatch = run('evaluate');
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /different graph snapshot/);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
