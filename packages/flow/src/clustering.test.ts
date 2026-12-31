import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GraphDb } from '@saguri/core';
import { clusterGraph } from './index.ts';
import { foldSingletons } from './communities.ts';

function fixture(check: (db: GraphDb) => void) {
  const db = GraphDb.open({ path: ':memory:' });
  try {
    db.db.run(
      "INSERT INTO files(id,path,lang,content_hash,size,indexed_at) VALUES(1,'app.php','php','h',0,0)",
    );
    db.db.run(
      "INSERT INTO files(id,path,lang,content_hash,size,indexed_at,provenance) VALUES(2,'vendor.php','php','h',0,0,'third_party')",
    );
    for (let n = 0; n < 12; n++)
      db.db.run(
        "INSERT INTO symbols(id,file_id,kind,name,qname,lang,line_start,line_end,col_start,col_end,off_start,off_end) VALUES(?,?,'function',?,?,'php',1,1,0,0,0,5)",
        [`n${n}`, n === 11 ? 2 : 1, `n${n}`, `n${n}`],
      );
    check(db);
  } finally {
    db.close();
  }
}
function flow(db: GraphDb, id: string, kind: string, steps: string[]) {
  db.db.run('INSERT INTO flows VALUES(?,?,?,?)', [id, steps[0] ?? 'n11', kind, 'h']);
  for (const step of steps) db.db.run('INSERT INTO flow_steps VALUES(?,?,0,1)', [id, step]);
}
function families(db: GraphDb): string[][] {
  return (db.db.prepare("SELECT id FROM clusters WHERE kind='family' ORDER BY id").all() as { id: string }[])
    .map(({ id }) =>
      (
        db.db.prepare('SELECT flow_id FROM cluster_flows WHERE cluster_id=? ORDER BY flow_id').all(id) as {
          flow_id: string;
        }[]
      ).map((row) => row.flow_id),
    )
    .sort((a, b) => a[0]!.localeCompare(b[0]!));
}

test('deduplicated signatures retain weighted similarity links and separate entry kinds', () => {
  fixture((db) => {
    const shared = Array.from({ length: 10 }, (_, n) => `n${n}`);
    flow(db, 'a', 'listener', shared);
    flow(db, 'b', 'listener', [...shared].reverse());
    flow(db, 'c', 'listener', [...shared, 'n10']);
    flow(db, 'd', 'command', shared);
    flow(db, 'e', 'command', [...shared, 'n10']);
    clusterGraph(db);
    // Repeated symbols have lower IDF than c's unique symbol, so the default
    // weighted cutoff separates c even though unweighted Jaccard exceeds 0.65.
    assert.deepEqual(families(db), [['a', 'b'], ['c'], ['d', 'e']]);
    clusterGraph(db, { cutoff: 0.5 });
    assert.deepEqual(families(db), [
      ['a', 'b', 'c'],
      ['d', 'e'],
    ]);
    const snapshot = db.db.prepare('SELECT * FROM clusters ORDER BY id').all();
    clusterGraph(db, { cutoff: 0.5 });
    assert.deepEqual(families(db), [
      ['a', 'b', 'c'],
      ['d', 'e'],
    ]);
    assert.deepEqual(db.db.prepare('SELECT * FROM clusters ORDER BY id').all(), snapshot);
  });
});

test('flows without first-party symbols never form families', () => {
  fixture((db) => {
    db.db.run("INSERT INTO entities(id,framework,kind,name) VALUES('effect','wp','hook','save')");
    db.db.run("INSERT INTO edges(src,dst,type) VALUES('n11','effect','wp:fires')");
    flow(db, 'empty-a', 'listener', []);
    flow(db, 'empty-b', 'listener', []);
    flow(db, 'vendor-a', 'listener', ['n11']);
    flow(db, 'vendor-b', 'listener', ['n11']);
    clusterGraph(db);
    assert.deepEqual(families(db), []);
  });
});

test('shared effects cannot merge flows with disjoint first-party symbols', () => {
  fixture((db) => {
    for (let n = 0; n < 3; n++) {
      db.db.run("INSERT INTO entities(id,framework,kind,name) VALUES(?,'wp','hook',?)", [
        `effect${n}`,
        `save${n}`,
      ]);
      for (const symbol of ['n0', 'n1'])
        db.db.run("INSERT INTO edges(src,dst,type) VALUES(?,?,'wp:fires')", [symbol, `effect${n}`]);
    }
    flow(db, 'a', 'listener', ['n0']);
    flow(db, 'b', 'listener', ['n1']);
    clusterGraph(db);
    assert.deepEqual(families(db), [['a'], ['b']]);
  });
});

function communities(db: GraphDb): string[][] {
  return (db.db.prepare("SELECT id FROM clusters WHERE kind='community'").all() as { id: string }[])
    .map(({ id }) =>
      (
        db.db
          .prepare('SELECT symbol_id FROM cluster_members WHERE cluster_id=? ORDER BY symbol_id')
          .all(id) as { symbol_id: string }[]
      ).map((row) => row.symbol_id),
    )
    .sort((a, b) => a[0]!.localeCompare(b[0]!));
}
// Symbols: [id, file, kind, declaring scope]. Scopes: [id, file, parent, kind, owning symbol].
const layout = {
  files: [
    [1, 'app.php', 'first_party'],
    [2, 'lib.php', 'first_party'],
    [3, 'other.php', 'first_party'],
    [4, 'vendor.php', 'third_party'],
  ] as const,
  scopes: [
    [10, 1, null, 'file', null],
    [11, 1, 10, 'class', 'c'],
    [12, 1, 11, 'function', 'm2'],
    [20, 2, null, 'file', null],
    [21, 2, 20, 'class', 'k'],
    [30, 3, null, 'file', null],
    [40, 4, null, 'file', null],
  ] as const,
  symbols: [
    ['c', 1, 'class', 10],
    ['f', 1, 'function', 10],
    ['g', 1, 'function', 10],
    ['h', 1, 'function', 10],
    ['m1', 1, 'method', 11],
    ['m2', 1, 'method', 11],
    ['p', 1, 'property', 11],
    ['v', 1, 'variable', 12],
    ['k', 2, 'class', 20],
    ['k1', 2, 'method', 21],
    ['u', 2, 'function', 20],
    ['z', 3, 'function', 30],
    ['w', 4, 'function', 40],
  ] as const,
  edges: [
    ['f', 'g', 'calls'],
    ['f', 'c', 'constructs'],
    ['g', 'w', 'calls'],
  ] as const,
};
function communityFixture(reverse: boolean, check: (db: GraphDb) => void) {
  const db = GraphDb.open({ path: ':memory:' });
  const order = <T>(items: readonly T[]) => (reverse ? [...items].reverse() : items);
  try {
    for (const [id, path, provenance] of order(layout.files))
      db.db.run(
        "INSERT INTO files(id,path,lang,content_hash,size,indexed_at,provenance) VALUES(?,?,'php','h',0,0,?)",
        [id, path, provenance],
      );
    // Parents first: scopes reference their parent scope.
    for (const [id, file, parent, kind] of layout.scopes)
      db.db.run(
        'INSERT INTO scopes(id,file_id,parent_id,kind,line_start,line_end,off_start,off_end) VALUES(?,?,?,?,1,1,0,0)',
        [id, file, parent, kind],
      );
    for (const [id, file, kind, scope] of order(layout.symbols))
      db.db.run(
        "INSERT INTO symbols(id,file_id,scope_id,kind,name,qname,lang,line_start,line_end,col_start,col_end,off_start,off_end) VALUES(?,?,?,?,?,?,'php',1,1,0,0,0,5)",
        [id, file, scope, kind, id, id],
      );
    for (const [id, , , , symbol] of layout.scopes)
      if (symbol) db.db.run('UPDATE scopes SET symbol_id=? WHERE id=?', [symbol, id]);
    for (const [src, dst, type] of order(layout.edges))
      db.db.run('INSERT INTO edges(src,dst,type) VALUES(?,?,?)', [src, dst, type]);
    check(db);
  } finally {
    db.close();
  }
}

test('isolated symbols fold into the community of their enclosing symbol or file', () => {
  communityFixture(false, (db) => {
    clusterGraph(db);
    assert.deepEqual(communities(db), [
      // Uncalled members join their class; a nested local follows its method;
      // the uncalled top-level h joins the community holding most of app.php.
      ['c', 'f', 'g', 'h', 'm1', 'm2', 'p', 'v'],
      // No community touches lib.php, so its isolated symbols form one group.
      ['k', 'k1', 'u'],
      // A file with one isolated symbol has nothing to fold into.
      ['z'],
    ]);
  });
});

test('singleton folding is independent of insertion order and stable across runs', () => {
  let forward: unknown[] = [];
  communityFixture(false, (db) => {
    clusterGraph(db);
    forward = db.db.prepare('SELECT * FROM clusters ORDER BY id').all();
    clusterGraph(db);
    assert.deepEqual(db.db.prepare('SELECT * FROM clusters ORDER BY id').all(), forward);
  });
  communityFixture(true, (db) => {
    clusterGraph(db);
    assert.deepEqual(db.db.prepare('SELECT * FROM clusters ORDER BY id').all(), forward);
  });
});

test('connected singletons join the neighbouring community with the strongest edge weight', () => {
  const neighbours = new Map([
    [
      'x',
      new Map([
        ['a', 1],
        ['b', 2],
        ['c', 1.5],
      ]),
    ],
    [
      'y',
      new Map([
        ['a', 1],
        ['b', 1],
      ]),
    ],
  ]);
  const folded = foldSingletons(
    [['a', 'a2'], ['b', 'b2'], ['c', 'c2'], ['x'], ['y']],
    neighbours,
    new Map(),
    new Map(),
  );
  // c's group weighs 1.5, a's 1 and b's 2; y's tie goes to the smaller group key.
  assert.deepEqual(folded, [
    ['a', 'a2', 'y'],
    ['b', 'b2', 'x'],
    ['c', 'c2'],
  ]);
});

test('third-party scopes do not change singleton folding', () => {
  let baseline: unknown[] = [];
  communityFixture(false, (db) => {
    clusterGraph(db);
    baseline = db.db.prepare('SELECT * FROM clusters ORDER BY id').all();
  });
  communityFixture(false, (db) => {
    // A vendor scope tree, one scope owned by the vendor symbol w, nested under
    // the vendor file scope. None of it is reachable from first-party symbols.
    db.db.run(
      "INSERT INTO scopes(id,file_id,parent_id,kind,line_start,line_end,off_start,off_end,symbol_id) VALUES(41,4,40,'class',1,1,0,0,'w')",
    );
    db.db.run(
      "INSERT INTO scopes(id,file_id,parent_id,kind,line_start,line_end,off_start,off_end) VALUES(42,4,41,'function',1,1,0,0)",
    );
    db.db.run("UPDATE scopes SET symbol_id='w' WHERE id=40");
    clusterGraph(db);
    assert.deepEqual(communities(db), [['c', 'f', 'g', 'h', 'm1', 'm2', 'p', 'v'], ['k', 'k1', 'u'], ['z']]);
    assert.deepEqual(db.db.prepare('SELECT * FROM clusters ORDER BY id').all(), baseline);
  });
});
