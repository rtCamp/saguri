import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ingest } from './pipeline.ts';

const PHP = `<?php
namespace Acme;
abstract class Base { public function __init__() { \\do_action('acme_saved'); } }
class Child extends Base { public function __init__() {} }
class Grandchild extends Child {}
function listener() { finish(); }
function finish() {}
function start(Base $base) { $base->__init__(); }
function alone() {}
add_action('acme_saved', 'Acme\\\\listener');
add_action('init', 'Acme\\\\start');
`;
let root: string;
before(async () => {
  root = mkdtempSync(join(tmpdir(), 'saguri-mermaid-'));
  writeFileSync(join(root, 'a.php'), PHP);
  writeFileSync(
    join(root, 'widget.php'),
    '<?php\nclass Widget extends WP_Widget { public function widget() {} }\n',
  );
  assert.equal((await ingest(root, new Map([['no-parallel', true]]))).status, 'ok');
});
after(() => rmSync(root, { recursive: true, force: true }));

const sgr = (...args: string[]) =>
  spawnSync(process.execPath, [join(import.meta.dirname, 'bin.ts'), ...args, '--repo', root], {
    encoding: 'utf8',
  });
function draw(...args: string[]): string {
  const result = sgr(...args, '--format', 'mermaid');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^flowchart LR\n/);
  return result.stdout;
}
/** Edges as `from label to`, by node label. */
function edges(text: string): string[] {
  const names = new Map(
    [...text.matchAll(/^  (\w+)[[(]+"(.*?)"/gm)].map((m) => [m[1]!, m[2]!.split('<br/>')[0]!]),
  );
  return [...text.matchAll(/^  (\w+) (-->|-\.->)\|"(\S+?)(?: [\d.]+)?"\| (\w+)$/gm)].map((m) => {
    assert.ok(names.has(m[1]!) && names.has(m[4]!), 'every edge joins two drawn nodes');
    return `${names.get(m[1]!)} ${m[3]} ${names.get(m[4]!)}`;
  });
}

test('path draws each hop in order', () => {
  assert.deepEqual(edges(draw('path', 'start', 'finish')), [
    'Acme\\\\start calls Acme\\\\Base::\\_\\_init\\_\\_',
    'Acme\\\\Base::\\_\\_init\\_\\_ wp:fires action acme_saved',
    'action acme_saved wp:dispatches Acme\\\\listener',
    'Acme\\\\listener calls Acme\\\\finish',
  ]);
});

test('an upward trace points from caller to callee', () => {
  assert.ok(edges(draw('trace', 'finish', '--up')).includes('Acme\\\\listener calls Acme\\\\finish'));
  assert.ok(edges(draw('trace', 'listener')).includes('Acme\\\\listener calls Acme\\\\finish'));
});

test('impact keeps the hooks between the symbol and what reaches it', () => {
  const found = edges(draw('impact', 'listener'));
  assert.ok(found.includes('action acme_saved wp:dispatches Acme\\\\listener'));
  assert.ok(found.some((edge) => edge.endsWith('wp:fires action acme_saved')));
});

test('impact draws overrides and subclasses as dashed arrows', () => {
  assert.ok(edges(draw('impact', 'Base::__init__')).some((edge) => edge.includes(' overrides ')));
  assert.deepEqual(
    edges(draw('impact', 'Acme\\Base')).filter((edge) => edge.includes(' extends ')),
    ['Acme\\\\Child extends Acme\\\\Base', 'Acme\\\\Grandchild extends Acme\\\\Child'],
  );
  const external = draw('impact', 'WP_Widget');
  assert.match(external, /WP_Widget<br\/>not in this index/);
  assert.deepEqual(edges(external), ['Widget extends WP_Widget']);
});

test('flow draws one entry point and asks for it when missing', () => {
  assert.ok(edges(draw('flow', '--symbol', 'start')).includes('Acme\\\\listener calls Acme\\\\finish'));
  assert.match(draw('flow', '--symbol', 'alone'), /no stored flow starts at alone/);
  const missing = sgr('flow', '--format', 'mermaid');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /needs --symbol/);
});

test('empty and cut-off results say so inside the diagram', () => {
  assert.match(draw('path', 'finish', 'start'), /note\["no path found"\]/);
  assert.match(draw('trace', 'start', '--budget', '1'), /more\["\d+ more not shown: raise --budget"\]/);
  assert.match(draw('trace', 'start', '--depth', '1'), /raise --depth or --limit/);
});

test('--format refuses other values, commands and output flags', () => {
  for (const args of [
    ['path', 'a', 'b', '--format', 'svg'],
    ['refs', 'finish', '--format', 'mermaid'],
    ['trace', 'start', '--format', 'mermaid', '--json'],
    ['trace', 'start', '--format', 'mermaid', '--budget', '-1'],
  ]) {
    const result = sgr(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^error: .*(format|budget)/);
  }
});
