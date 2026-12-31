import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GraphDb } from '@saguri/core';
import { trace } from './traversal.ts';

function graph(check: (db: GraphDb) => void) {
  const db = GraphDb.open({ path: ':memory:' });
  try {
    for (const id of ['a', 'b', 'c', 'd'])
      db.db.run("INSERT INTO entities(id,framework,kind,name) VALUES(?,'test','node',?)", [id, id]);
    check(db);
  } finally {
    db.close();
  }
}
const edge = (db: GraphDb, src: string, dst: string, confidence = 1, type = 'calls') =>
  db.db.run('INSERT INTO edges(src,dst,type,confidence) VALUES(?,?,?,?)', [src, dst, type, confidence]);

test('depth limits exclude seen cycles and edges below accumulated confidence', () => {
  graph((db) => {
    edge(db, 'a', 'b', 0.7);
    edge(db, 'b', 'a');
    edge(db, 'b', 'c', 0.6);
    edge(db, 'b', 'missing');
    const result = trace(db, 'a', { depth: 1 });
    assert.deepEqual(
      result.items.map((node) => node.id),
      ['a', 'b'],
    );
    assert.equal(result.truncated, false);
    assert.deepEqual(result.diagnostics.omitted, { depth: 0, fanout: 0, nodes: 0 });
    edge(db, 'b', 'd');
    const limited = trace(db, 'a', { depth: 1 });
    assert.equal(limited.truncated, true);
    assert.deepEqual(limited.diagnostics.reasons, ['depth']);
    assert.equal(limited.diagnostics.omitted.depth, 1);
  });
});

test('fanout applies to eligible destinations rather than raw cyclic or duplicate edges', () => {
  graph((db) => {
    edge(db, 'a', 'a');
    edge(db, 'a', 'b');
    edge(db, 'a', 'b', 1, 'constructs');
    edge(db, 'a', 'c');
    edge(db, 'a', 'd');
    const result = trace(db, 'a', { fanout: 2 });
    assert.deepEqual(
      result.items.map((node) => node.id),
      ['a', 'b', 'c'],
    );
    assert.deepEqual(result.diagnostics.reasons, ['fanout']);
    assert.equal(result.diagnostics.omitted.fanout, 1);
    assert.equal(result.diagnostics.caps.fanout, 2);
  });
});

test('node cap counts omitted expansions and fully visited boundary cycles do not truncate', () => {
  graph((db) => {
    edge(db, 'a', 'b');
    edge(db, 'b', 'a');
    const complete = trace(db, 'a', { limit: 2 });
    assert.equal(complete.truncated, false);
    assert.equal(complete.visited, 2);
    edge(db, 'a', 'c');
    edge(db, 'b', 'd');
    const limited = trace(db, 'a', { limit: 2 });
    assert.deepEqual(limited.diagnostics.reasons, ['nodes']);
    assert.equal(limited.diagnostics.omitted.nodes, 2);
    assert.equal(limited.items.length, 2);
    const atRoot = trace(db, 'a', { depth: 0 });
    assert.equal(atRoot.diagnostics.omitted.depth, 2);
  });
});

test('upward traces honor caps and missing roots return an empty complete result', () => {
  graph((db) => {
    edge(db, 'a', 'b');
    edge(db, 'c', 'b');
    const result = trace(db, 'b', { up: true, fanout: 1 });
    assert.deepEqual(
      result.items.map((node) => node.id),
      ['b', 'a'],
    );
    assert.equal(result.diagnostics.omitted.fanout, 1);
    assert.deepEqual(trace(db, 'missing').items, []);
    assert.equal(trace(db, 'missing').visited, 0);
  });
});

test('high-fanout traversal counts all eligible omissions while returning only capped nodes', () => {
  graph((db) => {
    db.transaction(() => {
      for (let n = 0; n < 10000; n++) {
        const id = `child_${String(n).padStart(5, '0')}`;
        db.db.run("INSERT INTO entities(id,framework,kind,name) VALUES(?,'test','node',?)", [id, id]);
        edge(db, 'a', id);
        if (n % 2 === 0) edge(db, 'a', id, 1, 'constructs');
      }
    });
    const result = trace(db, 'a', { fanout: 2 });
    assert.equal(result.items.length, 3);
    assert.equal(result.visited, 3);
    assert.equal(result.diagnostics.omitted.fanout, 9998);
    assert.deepEqual(result.diagnostics.reasons, ['fanout']);
  });
});
