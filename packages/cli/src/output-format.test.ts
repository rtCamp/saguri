import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatResult } from './output.ts';
import { parseArgs } from './index.ts';
import { toolArgs } from './tools.ts';

const decode = (value: any): any[] =>
  Array.isArray(value)
    ? value
    : value.rows.map((row: any[]) => ({
        ...value.common,
        ...Object.fromEntries(value.columns.map((key: string, index: number) => [key, row[index]])),
      }));

test('text reuses source signatures and shared paths without losing source or summaries', () => {
  const symbols = [0, 1].map((i) => ({
    id: `abcdef${i}123456`,
    qname: `f${i}`,
    path: 'app.ts',
    lineStart: 10 + i * 3,
    lineEnd: 12 + i * 3,
    signature: `function f${i}( value: number, )`,
    summary: 'Author summary.',
    why: 'matched the query',
    inlineSource: `function f${i}(\n value: number,\n) { return value; }`,
  }));
  const text = formatResult({ symbols, truncated: false }, { json: false }).text;
  assert.equal(text.match(/app\.ts/g)?.length, 1);
  for (const s of symbols) {
    assert.ok(text.includes(`id=${s.id.slice(0, 8)}`));
    assert.ok(text.includes(`${s.lineStart}-${s.lineEnd}`));
    assert.ok(text.includes(`${s.lineStart + 2}: ) { return value; }`));
    assert.equal(text.match(new RegExp(`function ${s.qname}\\(`, 'g'))?.length, 1);
  }
  assert.equal(text.match(/Author summary\./g)?.length, 2);
  const withJson = JSON.parse(formatResult({ symbols, truncated: false }, { json: true, budget: 8000 }).text);
  assert.deepEqual(withJson.symbols, symbols);
});

test('compact graph tables retain exact confidence, parent IDs, provenance and call sites', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({
    id: `long-identity-${i}`,
    qname: `node_${i}`,
    path: 'src/long/path/app.ts',
    line: 10 + i,
    type: 'calls',
    confidence: i === 0 ? 1 : 0.75,
    provenance: 'first_party',
    parent: i === 0 ? null : 'long-identity-0',
    callSites: [{ path: 'src/long/path/app.ts', line: 90 + i, col: 3 }],
  }));
  const value = { items, total: 12, truncated: false };
  const compact = formatResult(value, { json: false, compact: true });
  const plain = formatResult(value, { json: true });
  assert.ok(compact.text.length < plain.text.length);
  const result = JSON.parse(compact.text);
  assert.deepEqual(decode(result.items), items);
  assert.equal(result.total, 12);
  assert.equal(result.truncated, false);
  const args = parseArgs(['refs', 'node_0', '--compact']);
  assert.equal(args.flags.get('compact'), true);
  assert.deepEqual(args.positional, ['node_0']);
  assert.deepEqual(
    toolArgs(
      {
        name: 'refs',
        description: '',
        inputSchema: { properties: { symbol: { type: 'string' } }, required: ['symbol'] },
        run: () => null,
      },
      args.positional,
      args.flags,
    ),
    { symbol: 'node_0' },
  );
  assert.throws(() => formatResult(value, { json: true, compact: true }), /either/);
});

test('compact pages retain every record and reject stale cursors', () => {
  const items = Array.from({ length: 70 }, (_, i) => ({
    id: i,
    path: 'app.ts',
    qname: `node_${i}`,
    confidence: 0.75,
    parent: i ? i - 1 : null,
    callSites: [{ path: 'app.ts', line: i, col: 3 }],
  }));
  const seen: any[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = formatResult(
      { items, truncated: false },
      { json: false, compact: true, budget: 250, ...(cursor ? { cursor } : {}) },
    );
    assert.ok(page.text.length <= 751);
    const value = JSON.parse(page.text);
    const decoded = decode(value.items);
    assert.ok(decoded.length > 0);
    seen.push(...decoded);
    cursor = value.cursor ?? undefined;
    assert.ok(++pages < 100);
  } while (cursor);
  assert.ok(pages > 1);
  assert.deepEqual(seen, items);
  const first = JSON.parse(
    formatResult({ items, truncated: false }, { json: false, compact: true, budget: 250 }).text,
  );
  assert.throws(
    () =>
      formatResult(
        { items: [...items, { id: 100 }], truncated: false },
        { json: false, compact: true, cursor: first.cursor },
      ),
    /stale/,
  );
});

test('mixed records, JSON nulls and prototype-named columns retain JSON semantics', () => {
  for (const items of [
    [
      { a: 1, optional: undefined },
      { a: 2, optional: null },
    ],
    [{ a: 1 }, { b: 2 }],
    Array.from({ length: 8 }, (_, i) => ({
      id: i,
      toString: `value-${i}`,
      path: 'same/path',
      value: 'tab\tpipe|quote"\nUnicode 日本語',
      nullable: null,
      empty: '',
    })),
  ]) {
    const value = JSON.parse(formatResult({ items }, { json: false, compact: true, budget: 8000 }).text);
    assert.deepEqual(decode(value.items), JSON.parse(JSON.stringify(items)));
  }
});

test('text marks a caller that only reaches the symbol through override dispatch', () => {
  const site = [{ path: 'inc/base.php', line: 7, col: 5 }];
  const items = [
    {
      id: 'aaaaaaaa11',
      qname: 'Base::__construct',
      kind: 'method',
      path: 'inc/base.php',
      line: 5,
      type: 'calls',
      confidence: 0.7,
      provenance: 'first_party',
      dispatch: 'override',
      callSites: site,
    },
    {
      id: 'bbbbbbbb22',
      qname: 'Example::boot',
      kind: 'method',
      path: 'inc/example.php',
      line: 9,
      type: 'calls',
      confidence: 0.9,
      provenance: 'first_party',
      callSites: site,
    },
  ];
  const text = formatResult({ items, total: 2, truncated: false }, { json: false }).text;
  assert.match(text, /5 method Base::__construct id=aaaaaaaa \(override dispatch, confidence=0\.7\)/);
  assert.match(text, /9 method Example::boot id=bbbbbbbb$/m);
  assert.deepEqual(
    decode(
      JSON.parse(formatResult({ items, total: 2, truncated: false }, { json: false, compact: true }).text)
        .items,
    ),
    items,
  );
});
