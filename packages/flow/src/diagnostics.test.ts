import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GraphDb } from '@saguri/core';
import { updateFlows, flowCompleteness } from './index.ts';

function fixture(check: (db: GraphDb) => void) {
  const db = GraphDb.open({ path: ':memory:' });
  try {
    db.db.run(
      "INSERT INTO files(id,path,lang,content_hash,size,indexed_at) VALUES(1,'app.php','php','h',0,0)",
    );
    for (let n = 0; n < 10; n++)
      db.db.run(
        "INSERT INTO symbols(id,file_id,kind,name,qname,lang,line_start,line_end,col_start,col_end,off_start,off_end) VALUES(?,1,'function',?,?,'php',1,1,0,0,0,5)",
        [`n${n}`, `n${n}`, `n${n}`],
      );
    for (let n = 0; n < 9; n++)
      db.db.run("INSERT INTO edges(src,dst,type) VALUES(?,?,'calls')", [`n${n}`, `n${n + 1}`]);
    db.db.run("INSERT INTO entry_points VALUES('n0','listener')");
    check(db);
  } finally {
    db.close();
  }
}

test('persisted cap reasons survive incremental reuse and clear after affected flows disappear', () => {
  fixture((db) => {
    const first = updateFlows(db);
    assert.equal(first.recomputed, 1);
    assert.equal(db.getMeta('flows_truncated'), 'true');
    const details = JSON.parse(db.getMeta('flows_truncation')!);
    assert.equal(details.affected_entries, 1);
    assert.equal(details.affected_flows, 1);
    assert.equal(details.complete, false);
    assert.deepEqual(details.reasons, [
      { cap: 'depth', limit: 8, affected_entries: 1, affected_flows: 1, omitted_expansions: 1 },
    ]);
    const reused = updateFlows(db, [], []);
    assert.equal(reused.recomputed, 0);
    assert.deepEqual(reused.completeness, first.completeness);
    db.db.run('DELETE FROM entry_points');
    const cleared = updateFlows(db, [], []);
    assert.equal(cleared.flows, 0);
    assert.equal(db.getMeta('flows_truncated'), 'false');
    assert.equal(flowCompleteness(db).complete, true);
    assert.equal((db.db.prepare('SELECT count(*) n FROM flow_diagnostics').get() as { n: number }).n, 0);
  });
});

test('recomputing a previously capped flow resets aggregate status', () => {
  fixture((db) => {
    updateFlows(db);
    db.db.run("DELETE FROM edges WHERE src='n8'");
    const report = updateFlows(db, [], ['n8']);
    assert.equal(report.recomputed, 1);
    assert.equal(report.completeness.complete, true);
    assert.equal(db.getMeta('flows_truncated'), 'false');
    assert.deepEqual(JSON.parse(db.getMeta('flows_truncation')!).reasons, []);
  });
});

test('legacy flows without diagnostic records are unknown and cannot bypass recomputation', () => {
  fixture((db) => {
    updateFlows(db);
    db.db.run('DELETE FROM flow_diagnostics');
    assert.equal(flowCompleteness(db).unknown_flows, 1);
    assert.equal(flowCompleteness(db).complete, false);
    assert.equal(updateFlows(db, [], []).recomputed, 1);
    assert.equal(flowCompleteness(db).unknown_flows, 0);
  });
});

test('aggregate counts distinct entries when one entry has multiple flow kinds', () => {
  fixture((db) => {
    db.db.run("INSERT INTO entry_points VALUES('n0','command')");
    updateFlows(db);
    const summary = flowCompleteness(db);
    assert.equal(summary.affected_entries, 1);
    assert.equal(summary.affected_flows, 2);
    assert.equal(summary.reasons[0]!.affected_entries, 1);
    assert.equal(summary.reasons[0]!.affected_flows, 2);
    assert.equal(summary.reasons[0]!.omitted_expansions, 2);
  });
});
