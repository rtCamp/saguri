import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { expect } from '../../../scripts/test-assert.ts';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { buildRegistry } from '@saguri/registry/packs';

import { index } from './index.ts';
import { Writer } from './writer.ts';
import { ParseCache } from './cache.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Enough files, in enough languages, that a 4-worker pool actually shards
 *  work across more than one worker rather than degenerating to one. */
function fixture(count: number): Record<string, string> {
  const files: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    files[`src/Module${i}.php`] = `<?php
namespace App;
class Module${i} {
  public function run(Module${(i + 1) % count} $dep) {
    return $dep->helper(${i});
  }
  public function helper($n) { return $n * 2; }
}
`;
    files[`src/module${i}.js`] = `
export function run${i}(dep) {
  return dep.helper(${i});
}
export function helper${i}(n) {
  return n * 2;
}
`;
  }
  return files;
}

function writeFixture(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

async function buildIndex(root: string, parallel: boolean | number | undefined) {
  const registry = buildRegistry();
  const db = GraphDb.open({ path: ':memory:', root });
  const report = await index({ root, db, registry, ...(parallel !== undefined ? { parallel } : {}) });
  return { db, report };
}

/** Every insert-ordered table, dumped in insertion order (rowid), so two runs
 *  can be compared for byte-identical output -- not just equal counts. */
function dump(db: GraphDb) {
  const raw = db.db;
  const table = (name: string) => raw.query(`SELECT * FROM ${name} ORDER BY rowid`).all();
  return {
    // `mtime`/`indexed_at` are wall-clock, not parse output -- expected to
    // differ between two independently-written temp directories regardless of
    // whether the pool was used, so they're excluded rather than compared.
    files: raw.query(`SELECT id, path, lang, content_hash, size FROM files ORDER BY rowid`).all(),
    scopes: table('scopes'),
    symbols: table('symbols'),
    bindings: table('bindings'),
    refs: table('refs'),
  };
}

describe('ParserPool wired into index()', () => {
  test('pooled parsing is byte-identical to single-threaded parsing', async () => {
    // Cross two 64-file boundaries, so this covers ordered lookahead writes.
    const files = fixture(72);

    const rootA = mkdtempSync(join(tmpdir(), 'sgr-pool-a-'));
    dirs.push(rootA);
    writeFixture(rootA, files);

    const rootB = mkdtempSync(join(tmpdir(), 'sgr-pool-b-'));
    dirs.push(rootB);
    cpSync(rootA, rootB, { recursive: true });

    const single = await buildIndex(rootA, undefined);
    const pooled = await buildIndex(rootB, 4);

    expect(pooled.report.parsed).toBe(single.report.parsed);
    expect(pooled.report.stats).toEqual(single.report.stats);
    expect(pooled.report.withSyntaxErrors).toBe(single.report.withSyntaxErrors);
    expect(pooled.report.failed).toEqual(single.report.failed);

    const dumpA = dump(single.db);
    const dumpB = dump(pooled.db);
    // Row values carry the root path, which differs between the two temp
    // dirs -- strip it so the comparison is about the parse results, not the
    // fixture's location on disk.
    const scrub = (rows: unknown) =>
      JSON.parse(JSON.stringify(rows).split(rootA).join('<root>').split(rootB).join('<root>'));
    expect(scrub(dumpB.files)).toEqual(scrub(dumpA.files));
    expect(scrub(dumpB.scopes)).toEqual(scrub(dumpA.scopes));
    expect(scrub(dumpB.symbols)).toEqual(scrub(dumpA.symbols));
    expect(scrub(dumpB.bindings)).toEqual(scrub(dumpA.bindings));
    expect(scrub(dumpB.refs)).toEqual(scrub(dumpA.refs));
  });

  test('pooled indexing parses every file with no failures', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sgr-pool-plain-'));
    dirs.push(root);
    writeFixture(root, fixture(6));

    const { report } = await buildIndex(root, 2);
    expect(report.failed).toEqual([]);
    expect(report.parsed).toBe(12);
  });

  test('a file write failure does not drop files in the lookahead batch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sgr-pool-failure-'));
    dirs.push(root);
    writeFixture(root, fixture(72));
    const original = Writer.prototype.write;
    Writer.prototype.write = function (input) {
      if (input.path === 'src/Module15.php') throw new Error('injected file failure');
      return original.call(this, input);
    };
    const db = GraphDb.open({ path: ':memory:', root });
    try {
      const report = await index({ root, db, registry: buildRegistry(), parallel: 4 });
      assert.equal(report.parsed, 143);
      assert.deepEqual(report.failed, [{ path: 'src/Module15.php', error: 'injected file failure' }]);
      assert.equal((db.db.prepare('SELECT count(*) n FROM files').get() as { n: number }).n, 143);
      assert.equal(report.changedPaths.length, 143);
      assert.ok(db.db.prepare("SELECT id FROM files WHERE path='src/module71.js'").get());
    } finally {
      Writer.prototype.write = original;
      db.close();
    }
  });

  test('a transaction failure shuts down queued lookahead parsing', { timeout: 10000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'sgr-pool-abort-'));
    dirs.push(root);
    writeFixture(root, fixture(72));
    const db = GraphDb.open({ path: ':memory:', root });
    const original = db.transactionAsync.bind(db);
    let transactions = 0;
    db.transactionAsync = async (fn) => {
      if (++transactions === 1) throw new Error('injected transaction failure');
      return original(fn);
    };
    try {
      await assert.rejects(
        index({ root, db, registry: buildRegistry(), parallel: 4 }),
        /injected transaction failure/,
      );
      assert.equal((db.db.prepare('SELECT count(*) n FROM files').get() as { n: number }).n, 0);
    } finally {
      db.close();
    }
  });

  test('a lookahead cache failure rejects cleanly and closes the pool', { timeout: 10000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'sgr-pool-cache-abort-'));
    dirs.push(root);
    writeFixture(root, fixture(72));
    const db = GraphDb.open({ path: ':memory:', root });
    const original = ParseCache.prototype.set;
    ParseCache.prototype.set = function (key, outcome) {
      // All PHP files sort before JS: this result belongs to the second batch.
      if (outcome.path === 'src/module15.js') throw new Error('injected cache failure');
      return original.call(this, key, outcome);
    };
    try {
      await assert.rejects(
        index({ root, db, registry: buildRegistry(), parallel: 4 }),
        /injected cache failure/,
      );
    } finally {
      ParseCache.prototype.set = original;
      db.close();
    }
  });
});
