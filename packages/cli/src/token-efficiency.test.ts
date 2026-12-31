import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { resolve } from '@saguri/resolve';
import { buildRegistry } from '@saguri/registry/packs';
import { contextPack, getSymbol, lookup, reindexSearch, search } from '@saguri/query';
import { formatResult } from './output.ts';

test('named prose queries surface implementation and helpers without unrelated callers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-context-'));
  const db = GraphDb.open({ root });
  try {
    writeFileSync(
      join(root, 'app.ts'),
      `/** Maps a value. */
export function namedFunction(value: number) { return helperFunction(value); }
export function helperFunction(value: number) { return value + 1; }
/** ${'namedFunction branch optionalFlag workflow '.repeat(30)} */
export function unrelatedCaller() { return namedFunction(1); }
`,
    );
    await index({ root, db, registry: buildRegistry() });
    resolve({ db });
    reindexSearch(db);
    const query = 'Explain namedFunction branch optionalFlag workflow';
    assert.equal(search(db, query).items[0]!.name, 'namedFunction');
    const pack = contextPack(db, query);
    assert.deepEqual(
      pack.symbols.map((s) => s.name),
      ['namedFunction', 'helperFunction'],
    );
    const text = formatResult(pack, { json: false }).text;
    assert.match(text, /return helperFunction\(value\)/);
    assert.match(text, /return value \+ 1/);
    assert.doesNotMatch(text, /docFields|unrelatedCaller/);
    const printed = text.match(/id=([\da-f]+)/)![1]!;
    assert.equal(lookup(db, printed), lookup(db, '#' + printed));
    const detail = getSymbol(db, lookup(db, printed)!)!;
    assert.ok('docFields' in JSON.parse(formatResult(detail, { json: true, body: true }).text));
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('compact symbol responses preserve source coordinates and report absent bodies', () => {
  const detail = {
    id: 'abcdef1234567890',
    qname: 'longFunction',
    path: 'app.ts',
    lineStart: 30,
    lineEnd: 90,
    signature: 'function longFunction()',
    summary: 'A function.',
    doc: 'x'.repeat(20_000),
    docFields: 'x'.repeat(20_000),
    inlineSource: null,
  };
  const shown = formatResult(detail, { json: false, body: true });
  assert.match(shown.text, /Body not stored; sgr source abcdef12/);
  assert.match(shown.text, /app\.ts:30-90/);
  assert.equal(shown.truncated, false);
  const pack = formatResult(
    { symbols: [detail], hooks: [], entities: [], truncated: false },
    { json: false, budget: 500 },
  );
  assert.match(pack.text, /id=abcdef12/);
  assert.ok(pack.text.length <= 1500);
});

test('text pages budget actual numbered bodies and preserve every item', () => {
  const symbols = Array.from({ length: 8 }, (_, i) => ({
    id: `symbol${i}`,
    path: 'app.ts',
    qname: `f${i}`,
    lineStart: i * 10,
    lineEnd: i * 10 + 4,
    inlineSource: 'function f() {\n' + '  work();\n'.repeat(20) + '}',
    docFields: 'duplicate'.repeat(500),
  }));
  const value = { symbols, truncated: false };
  let cursor: string | undefined;
  const shown: string[] = [];
  do {
    const page = formatResult(value, { json: false, budget: 350, ...(cursor ? { cursor } : {}) });
    assert.ok(page.text.length <= 1051);
    const ids = [...page.text.matchAll(/id=(\w+)/g)].map((match) => match[1]!);
    assert.ok(ids.length > 0);
    shown.push(...ids);
    cursor = page.text.match(/cursor=([\w-]+)/)?.[1];
  } while (cursor);
  assert.deepEqual(
    shown,
    symbols.map((s) => s.id),
  );
});

test('readonly queries wait for a transient SQLite lock instead of failing immediately', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-read-lock-'));
  const db = GraphDb.open({ root });
  let locked = false;
  try {
    db.setMeta('answer', 'ready');
    db.db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
    locked = true;
    const code = `import {GraphDb} from '@saguri/core';console.log('started');const db=GraphDb.open({root:process.argv[1],readonly:true});console.log(db.getMeta('answer'));db.close();`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, root], {
      cwd: new URL('../../../', import.meta.url),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '',
      error = '';
    let release: ReturnType<typeof setTimeout> | undefined;
    child.stdout.on('data', (part) => {
      output += part;
      if (!release && output.includes('started'))
        release = setTimeout(() => {
          db.db.exec('COMMIT');
          locked = false;
        }, 150);
    });
    child.stderr.on('data', (part) => {
      error += part;
    });
    const exit = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    if (release) clearTimeout(release);
    assert.equal(exit, 0, error);
    assert.match(output, /started\nready/);
    assert.equal(locked, false);
  } finally {
    if (locked) db.db.exec('ROLLBACK');
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
