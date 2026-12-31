import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GraphDb } from '@saguri/core';
import type { ExtractResult } from '@saguri/parse';
import { Writer } from './writer.ts';

test('a failed file write restores the prior graph and impact state', () => {
  const db = GraphDb.open({ path: ':memory:' });
  const writer = new Writer(db);
  const symbol = {
    scopeLocalId: 1,
    kind: 'function',
    name: 'f',
    qname: 'f',
    lineStart: 1,
    lineEnd: 1,
    colStart: 0,
    colEnd: 1,
    offStart: 0,
    offEnd: 1,
  };
  const result: ExtractResult = {
    scopes: [
      {
        localId: 1,
        parentLocalId: null,
        kind: 'file',
        name: 'a.js',
        lineStart: 1,
        lineEnd: 1,
        offStart: 0,
        offEnd: 1,
      },
    ],
    symbols: [symbol],
    bindings: [],
    refs: [],
    imports: [],
  };
  const input = { path: 'a.js', lang: 'javascript', contentHash: 'good', size: 1, mtime: null, result };
  const snapshot = () =>
    JSON.stringify(
      ['files', 'symbols', 'scopes', 'refs', 'bindings', 'file_shapes'].map((table) =>
        db.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      ),
    );
  try {
    writer.write(input);
    const before = snapshot(),
      stats = { ...writer.stats },
      impact = JSON.stringify(writer.impact.changes);
    const invalid = { ...symbol, name: null as unknown as string, qname: 'invalid' };
    assert.throws(() =>
      writer.write({
        ...input,
        contentHash: 'bad',
        result: { ...result, symbols: [{ ...symbol, name: 'g', qname: 'g' }, invalid] },
      }),
    );
    assert.equal(snapshot(), before);
    assert.deepEqual(writer.stats, stats);
    assert.equal(JSON.stringify(writer.impact.changes), impact);
    db.transaction(() => writer.write({ ...input, contentHash: 'recovered' }));
    assert.equal(
      (db.db.prepare('SELECT content_hash FROM files').get() as { content_hash: string }).content_hash,
      'recovered',
    );
  } finally {
    db.close();
  }
});

test('reference batches preserve order and a later batch failure rolls back the whole file', () => {
  const db = GraphDb.open({ path: ':memory:' });
  const writer = new Writer(db);
  const result: ExtractResult = {
    scopes: [
      {
        localId: 1,
        parentLocalId: null,
        kind: 'file',
        name: 'a.js',
        lineStart: 1,
        lineEnd: 100,
        offStart: 0,
        offEnd: 100,
      },
    ],
    symbols: [],
    bindings: [],
    imports: [],
    refs: Array.from({ length: 79 }, (_, i) => ({
      scopeLocalId: 1,
      name: `call${i}`,
      receiver: null,
      role: 'call',
      line: i + 1,
      col: 0,
      off: i,
    })),
  };
  const input = { path: 'a.js', lang: 'javascript', contentHash: 'good', size: 100, mtime: null, result };
  try {
    writer.write(input);
    const before = db.db.prepare('SELECT * FROM refs ORDER BY id').all();
    assert.deepEqual(
      before.map((row: any) => row.name),
      result.refs.map((ref) => ref.name),
    );
    const stats = { ...writer.stats };
    const refs = result.refs.map((ref) => ({ ...ref }));
    refs[70]!.name = null as unknown as string;
    assert.throws(() => writer.write({ ...input, contentHash: 'bad', result: { ...result, refs } }));
    assert.deepEqual(db.db.prepare('SELECT * FROM refs ORDER BY id').all(), before);
    assert.deepEqual(writer.stats, stats);
    assert.equal(
      (db.db.prepare('SELECT content_hash FROM files').get() as { content_hash: string }).content_hash,
      'good',
    );
  } finally {
    db.close();
  }
});

test('a run that links everything again does not collect what changed', () => {
  const db = GraphDb.open({ path: ':memory:' });
  const file = (name: string): ExtractResult => ({
    scopes: [
      {
        localId: 1,
        parentLocalId: null,
        kind: 'file',
        name: 'a.js',
        lineStart: 1,
        lineEnd: 1,
        offStart: 0,
        offEnd: 1,
      },
    ],
    symbols: [
      {
        scopeLocalId: 1,
        kind: 'function',
        name,
        qname: name,
        lineStart: 1,
        lineEnd: 1,
        colStart: 0,
        colEnd: 1,
        offStart: 0,
        offEnd: 1,
      },
    ],
    bindings: [],
    refs: [],
    imports: [],
  });
  const write = (writer: Writer, path: string, name: string) =>
    writer.write({ path, lang: 'javascript', contentHash: name, size: 1, mtime: null, result: file(name) });
  try {
    const first = new Writer(db);
    const target = write(first, 'a.js', 'before');
    const user = write(first, 'b.js', 'user');
    db.db.run('INSERT INTO deps(file_id,depends_on) VALUES(?,?)', [user, target]);
    const scoped = new Writer(db);
    write(scoped, 'a.js', 'after');
    assert.deepEqual(scoped.impact.changes.dependents, ['b.js']);
    const everything = new Writer(db);
    everything.impact.changes.global = true;
    write(everything, 'a.js', 'last');
    everything.removeFile('a.js');
    assert.deepEqual(everything.impact.changes, { names: [], dependents: [], global: true });
  } finally {
    db.close();
  }
});
