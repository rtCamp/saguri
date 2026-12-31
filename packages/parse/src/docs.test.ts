import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDoc } from './docs.ts';

const spaces = ' '.repeat(100_000);
// Each input made one of the old patterns backtrack for seconds. The line
// separator stops `.` from matching, so the old pattern failed and retried.
const slow: Record<string, string> = {
  'unclosed tags': '<'.repeat(100_000),
  'unclosed inline tag': `{@link${spaces}x`,
  'block tag': `@x${spaces}y\u2028y`,
  'reST field without a second colon': `:type${spaces}x`,
  'reST field text': `:type x:${spaces}y\u2028y`,
  'param text': `:param x${spaces}y\u2028y:z`,
  'NumPy parameter': `Parameters\nx:${spaces}y\u2028y`,
  'Google parameter': `Args:\nx:${spaces}y\u2028y`,
  'Google parameter type': `Args:\nx:${spaces}y`,
};
for (const [name, doc] of Object.entries(slow)) {
  test(`doc parsing stays fast on hostile input: ${name}`, () => {
    const started = performance.now();
    parseDoc(doc);
    assert.ok(performance.now() - started < 1000);
  });
}

test('doc fields keep their names, types and text', () => {
  const doc = parseDoc(
    [
      'Save <b>one</b> {@link Invoice}, 2 < 3.',
      '',
      '@param int $id - The {@code id}',
      '@param {string} [name=x] Name',
      ':param total: Sum',
      ':type total: float',
      '@return bool Saved',
    ].join('\n'),
  );
  assert.equal(doc.summary, 'Save one Invoice, 2 < 3.');
  assert.deepEqual(doc.params, [
    { name: 'id', type: 'int', description: 'The id' },
    { name: 'name', type: 'string', description: 'Name' },
    { name: 'total', type: 'float', description: 'Sum' },
  ]);
  assert.deepEqual(doc.returns, ['bool Saved']);
  const google = parseDoc('Args:\n  a (int): First\n  b: str: Second\n  c: Third\n  more');
  assert.deepEqual(google.params, [
    { name: 'a', type: 'int', description: 'First' },
    { name: 'b', type: 'str', description: 'Second' },
    { name: 'c', type: '', description: 'Third more' },
  ]);
  assert.deepEqual(parseDoc('Parameters\n---\nid : int').params, [
    { name: 'id', type: 'int', description: '' },
  ]);
});
