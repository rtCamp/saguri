import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GraphDb, type FamilyQuality } from '@saguri/core';
import { buildFamilies } from './families.ts';
import { clusterGraph } from './index.ts';

const clusters = (db: GraphDb) =>
  (
    db.db
      .prepare(
        'SELECT c.id,c.kind,c.fingerprint,q.quality FROM clusters c LEFT JOIN cluster_quality q ON q.cluster_id=c.id ORDER BY c.id',
      )
      .all() as { id: string; kind: string; fingerprint: string; quality: string | null }[]
  ).map((cluster) => ({
    ...cluster,
    quality: cluster.quality ? (JSON.parse(cluster.quality) as FamilyQuality) : null,
  }));

function fixture(check: (db: GraphDb, flow: (id: string, symbols: string[], kind?: string) => void) => void) {
  const db = GraphDb.open({ path: ':memory:' });
  try {
    db.db.run(
      "INSERT INTO files(id,path,lang,content_hash,size,indexed_at) VALUES(1,'app.ts','synthetic','h',0,0)",
    );
    const flow = (id: string, symbols: string[], kind = 'http') => {
      for (const symbol of symbols)
        db.db.run(
          "INSERT OR IGNORE INTO symbols(id,file_id,kind,name,qname,lang,line_start,line_end,col_start,col_end,off_start,off_end) VALUES(?,1,'function',?,?,'synthetic',1,1,0,0,0,0)",
          [symbol, symbol, symbol],
        );
      db.db.run('INSERT INTO flows VALUES(?,?,?,?)', [id, symbols[0]!, kind, 'h']);
      for (const [depth, symbol] of symbols.entries())
        db.db.run('INSERT INTO flow_steps VALUES(?,?,?,1)', [id, symbol, depth]);
    };
    check(db, flow);
  } finally {
    db.close();
  }
}
const groups = (db: GraphDb) => buildFamilies(db).map((group) => group.flows);

test('a hub cannot bridge families whose endpoints do not match', () =>
  fixture((db, flow) => {
    const core = Array.from({ length: 8 }, (_, i) => `shared${i}`);
    flow('a', [...core, 'left1', 'left2']);
    flow('b', [...core, 'left1', 'left2', 'right1', 'right2']);
    flow('c', [...core, 'right1', 'right2']);
    assert.deepEqual(groups(db), [['a', 'b'], ['c']]);
    const quality = buildFamilies(db)[0]!.quality;
    assert.ok(quality.minimum_pairwise_jaccard! >= 0.65);
    assert.equal(quality.minimum_shared_tokens, 10);
    assert.equal(quality.shared_symbol_count, 10);
  }));

test('ubiquitous utilities contribute less than domain evidence', () =>
  fixture((db, flow) => {
    const utilities = Array.from({ length: 15 }, (_, i) => `utility${i}`);
    for (let n = 0; n < 20; n++)
      flow(`flow${String(n).padStart(2, '0')}`, [
        ...utilities,
        ...Array.from({ length: 5 }, (_, i) => `domain${n}_${i}`),
      ]);
    assert.equal(buildFamilies(db).length, 20);
  }));

test('small signatures need shared evidence and identical entry kinds', () =>
  fixture((db, flow) => {
    flow('a', ['only']);
    flow('b', ['only']);
    flow('c', ['one', 'two']);
    flow('d', ['one', 'two']);
    flow('e', ['one', 'two'], 'cron');
    assert.deepEqual(groups(db), [['a'], ['b'], ['c', 'd'], ['e']]);
  }));

test('reversed forward call edges separate equal symbol sets', () =>
  fixture((db, flow) => {
    flow('a', ['one', 'two', 'three']);
    flow('b', ['three', 'two', 'one']);
    for (const [src, dst] of [
      ['one', 'two'],
      ['two', 'three'],
      ['three', 'two'],
      ['two', 'one'],
    ])
      db.db.run("INSERT INTO edges(src,dst,type) VALUES(?,?,'calls')", [src!, dst!]);
    assert.deepEqual(groups(db), [['a'], ['b']]);
  }));

test('generic effects and vendor effects cannot create a match', () =>
  fixture((db, flow) => {
    flow('a', ['shared', 'left']);
    flow('b', ['shared', 'right']);
    db.db.run(
      "INSERT INTO entities(id,framework,kind,name,meta) VALUES('unknown','test','option','<anything>','{}')",
    );
    for (const src of ['left', 'right'])
      db.db.run("INSERT INTO edges(src,dst,type) VALUES(?,'unknown','test:writes')", [src]);
    assert.deepEqual(groups(db), [['a'], ['b']]);
    db.db.run("UPDATE entities SET name='specific' WHERE id='unknown'");
    // Even a concrete effect cannot overwhelm the minimum similarity cutoff.
    assert.deepEqual(groups(db), [['a'], ['b']]);
    db.db.run("UPDATE files SET provenance='third_party'");
    assert.deepEqual(groups(db), []);
  }));

test('concrete hooks distinguish otherwise equal tiny flows', () =>
  fixture((db, flow) => {
    flow('a', ['left', 'shared']);
    flow('b', ['right', 'shared']);
    for (const [name, entry] of [
      ['save', 'left'],
      ['delete', 'right'],
    ]) {
      db.db.run("INSERT INTO entities(id,framework,kind,name) VALUES(?,'wordpress','action',?)", [
        name!,
        name!,
      ]);
      db.db.run("INSERT INTO edges(src,dst,type) VALUES(?,?,'wp:dispatches')", [name!, entry!]);
    }
    assert.deepEqual(groups(db), [['a'], ['b']]);
  }));

test('shared graph facts preserve forward depth, Unicode effects and provenance boundaries', () =>
  fixture((db, flow) => {
    flow('a', ['entry_a', 'shared1', 'shared2']);
    flow('b', ['entry_b', 'shared2', 'shared1']);
    db.db.run(
      "INSERT INTO symbols(id,file_id,kind,name,qname,lang,line_start,line_end,col_start,col_end,off_start,off_end) VALUES('container',1,'file','app.ts','app.ts','synthetic',1,1,0,0,0,0)",
    );
    db.db.run("INSERT INTO flow_steps VALUES('a','container',0,1)");
    db.db.run(
      "INSERT INTO files(id,path,lang,content_hash,size,indexed_at,provenance) VALUES(2,'vendor.ts','synthetic','h',0,0,'third_party')",
    );
    db.db.run(
      "INSERT INTO symbols(id,file_id,kind,name,qname,lang,line_start,line_end,col_start,col_end,off_start,off_end) VALUES('vendor',2,'function','vendor','vendor','synthetic',1,1,0,0,0,0)",
    );
    db.db.run("INSERT INTO flow_steps VALUES('a','vendor',3,1),('b','vendor',3,1)");
    for (const [id, name, src] of [
      ['ascii', 'a', 'shared1'],
      ['bmp', '\uE000', 'shared1'],
      ['astral', '🙂', 'shared1'],
      ['file_effect', 'container effect', 'container'],
      ['vendor_effect', 'vendor effect', 'vendor'],
    ]) {
      db.db.run("INSERT INTO entities(id,framework,kind,name) VALUES(?,'test','option',?)", [id!, name!]);
      db.db.run("INSERT INTO edges(src,dst,type) VALUES(?,?,'test:writes')", [src!, id!]);
    }
    db.db.run("INSERT INTO edges(src,dst,type) VALUES('shared1','shared2','calls')");
    const family = buildFamilies(db, { cutoff: 0, smallSignatureCutoff: 0 })[0]!;
    assert.deepEqual(family.flows, ['a', 'b']);
    assert.deepEqual(family.members, ['entry_a', 'entry_b', 'shared1', 'shared2']);
    assert.equal(family.effects.length, 4);
    assert.ok(family.effects.some((effect) => effect.endsWith(':container effect')));
    assert.ok(family.effects.every((effect) => !effect.endsWith(':vendor effect')));
    // Two symbols plus three effects are common. The forward edge belongs only
    // to a; b contains both endpoints but traverses their depths in reverse.
    assert.equal(family.quality.shared_token_count, 5);
  }));

test('families are capped and quality survives rebuilds', () =>
  fixture((db, flow) => {
    for (let n = 0; n < 6; n++) flow(`flow${n}`, ['one', 'two']);
    clusterGraph(db, { maxFlows: 3, suspectFlows: 3 });
    const first = clusters(db),
      families = first.filter((cluster) => cluster.kind === 'family');
    assert.equal(families.length, 2);
    assert.ok(families.every((cluster) => cluster.quality?.flow_count === 3 && cluster.quality.suspect));
    assert.ok(families.some((cluster) => cluster.quality?.reasons.includes('family_size_cap')));
    assert.ok(families.every((cluster) => cluster.quality?.average_pairwise_jaccard === 1));
    assert.ok(families.every((cluster) => cluster.quality?.scope === 'canonical_family'));
    clusterGraph(db, { maxFlows: 3, suspectFlows: 3 });
    assert.deepEqual(clusters(db), first);
  }));

test('interleaved duplicates retain flow order, cap counts and singleton quality', () =>
  fixture((db, flow) => {
    flow('a', ['one', 'two']);
    flow('b', ['other', 'third']);
    flow('c', ['two', 'one']);
    flow('d', ['third', 'other']);
    flow('e', ['one', 'two']);
    const families = buildFamilies(db, { maxFlows: 2 });
    assert.deepEqual(
      families.map((family) => family.flows),
      [['a', 'c'], ['b', 'd'], ['e']],
    );
    assert.deepEqual(
      families.map((family) => family.quality.flow_count),
      [2, 2, 1],
    );
    assert.deepEqual(
      families.map((family) => family.quality.average_pairwise_jaccard),
      [1, 1, null],
    );
    assert.ok(families[0]!.quality.reasons.includes('family_size_cap'));
  }));

test('singletons have unknown cohesion and invalid tuning fails before persistence', () =>
  fixture((db, flow) => {
    flow('a', ['one']);
    assert.equal(buildFamilies(db)[0]!.quality.average_pairwise_jaccard, null);
    assert.throws(() => clusterGraph(db, { maxFlows: 0 }), /positive integer/);
    assert.throws(() => clusterGraph(db, { cutoff: NaN }), /between 0 and 1/);
  }));

test('weighted candidate pruning agrees with exhaustive matching across cutoffs and caps', () =>
  fixture((db, flow) => {
    let seed = 7183;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const definitions: { id: string; tokens: Set<string>; kind: string }[] = [];
    for (let n = 0; n < 60; n++) {
      const id = `flow${String(n).padStart(2, '0')}`,
        kind = n % 7 === 0 ? 'cron' : 'http';
      const symbols = new Set<string>(['hub']);
      for (let k = 0; k < 30; k++) if (random() < 0.3) symbols.add(`symbol${k}`);
      if (n % 9 === 0) {
        symbols.clear();
        symbols.add('tiny');
        symbols.add('pair');
      }
      // Repeated signatures arrive after unrelated flows, so deduplication must
      // preserve greedy insertion order rather than clustering duplicates first.
      if (n > 0 && n % 6 === 0) {
        const previous = definitions[n - 3]!;
        symbols.clear();
        for (const token of previous.tokens) symbols.add(token);
      }
      flow(id, [...symbols], kind);
      definitions.push({ id, tokens: symbols, kind });
    }
    // Exhaustively score every prior family. This oracle has no candidate index,
    // weight-ratio pruning or cached pair scores, so missed candidates are visible.
    const weights = new Map<string, Map<string, number>>();
    for (const kind of ['http', 'cron']) {
      const cohort = definitions.filter((flow) => flow.kind === kind),
        counts = new Map<string, number>();
      for (const flow of cohort)
        for (const token of flow.tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
      weights.set(
        kind,
        new Map(
          [...counts].map(([token, count]) => [
            token,
            Math.max(0.05, Math.log((cohort.length + 1) / (count + 0.5))),
          ]),
        ),
      );
    }
    for (const cutoff of [0, 0.2, 0.65, 1])
      for (const maxFlows of [1, 5, 100])
        for (const minSharedTokens of [1, 2, 4]) {
          const exhaustive: (typeof definitions)[] = [];
          for (const current of definitions) {
            let best = -1,
              bestScore = -1;
            for (const [at, group] of exhaustive.entries()) {
              if (group.length >= maxFlows) continue;
              let minimum = 1,
                qualified = true;
              for (const other of group) {
                if (current.kind !== other.kind) {
                  qualified = false;
                  break;
                }
                const shared = [...current.tokens].filter((token) => other.tokens.has(token));
                const union = new Set([...current.tokens, ...other.tokens]),
                  idf = weights.get(current.kind)!;
                const score =
                  shared.reduce((sum, token) => sum + idf.get(token)!, 0) /
                  [...union].reduce((sum, token) => sum + idf.get(token)!, 0);
                const threshold =
                  Math.min(current.tokens.size, other.tokens.size) <= 3 ? Math.max(cutoff, 0.8) : cutoff;
                if (!shared.length || shared.length < minSharedTokens || score < threshold) {
                  qualified = false;
                  break;
                }
                minimum = Math.min(minimum, score);
              }
              if (qualified && minimum > bestScore) {
                best = at;
                bestScore = minimum;
              }
            }
            if (best < 0) {
              best = exhaustive.length;
              exhaustive.push([]);
            }
            exhaustive[best]!.push(current);
          }
          const actual = buildFamilies(db, { cutoff, maxFlows, minSharedTokens });
          assert.deepEqual(
            actual.map((group) => group.flows),
            exhaustive.map((group) => group.map((flow) => flow.id)),
            `cutoff=${cutoff}, maxFlows=${maxFlows}, shared=${minSharedTokens}`,
          );
          for (const [at, group] of exhaustive.entries()) {
            const scores: number[] = [],
              sharedCounts: number[] = [];
            for (let i = 0; i < group.length; i++)
              for (let j = i + 1; j < group.length; j++) {
                const a = group[i]!,
                  b = group[j]!,
                  idf = weights.get(a.kind)!;
                const shared = [...a.tokens].filter((token) => b.tokens.has(token));
                scores.push(
                  shared.reduce((sum, token) => sum + idf.get(token)!, 0) /
                    [...new Set([...a.tokens, ...b.tokens])].reduce((sum, token) => sum + idf.get(token)!, 0),
                );
                sharedCounts.push(shared.length);
              }
            const quality = actual[at]!.quality;
            assert.equal(quality.flow_count, group.length);
            assert.equal(quality.minimum_shared_tokens, scores.length ? Math.min(...sharedCounts) : null);
            if (scores.length) {
              assert.ok(
                Math.abs(
                  quality.average_pairwise_jaccard! -
                    scores.reduce((sum, score) => sum + score, 0) / scores.length,
                ) < 1e-12,
              );
              assert.ok(Math.abs(quality.minimum_pairwise_jaccard! - Math.min(...scores)) < 1e-12);
            } else assert.equal(quality.average_pairwise_jaccard, null);
          }
        }
  }));
