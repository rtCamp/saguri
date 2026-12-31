import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { composerModuleMap } from './composer.ts';
import { FileParser } from '@saguri/parse';
import { extractPhp } from './extract.ts';

test('Composer classmap reads source declarations without evaluating loaders', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-classmap-'));
  try {
    mkdirSync(join(root, 'legacy'));
    writeFileSync(
      join(root, 'composer.json'),
      JSON.stringify({ autoload: { classmap: ['legacy/', 'extra.php'] } }),
    );
    writeFileSync(
      join(root, 'legacy', 'odd.php'),
      '<?php namespace Acme; class Widget {} interface Contract {}',
    );
    writeFileSync(join(root, 'extra.php'), '<?php class Extra {} throw new Exception("never executed");');
    assert.deepEqual(await composerModuleMap(root), [
      { prefix: 'Acme\\Widget', directory: 'legacy/odd.php', sourceRoot: '' },
      { prefix: 'Acme\\Contract', directory: 'legacy/odd.php', sourceRoot: '' },
      { prefix: 'Extra', directory: 'extra.php', sourceRoot: '' },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('computed includes and autoload callbacks are flagged as unresolved runtime loading', async () => {
  const parser = await FileParser.create([
    {
      id: 'php',
      grammarPath: new URL('../../../grammars/tree-sitter-php.wasm', import.meta.url).pathname,
      extract: extractPhp,
    },
  ]);
  const outcome = parser.parse({
    path: 'loader.php',
    languageId: 'php',
    source: `<?php require $base . '/file.php'; require 'literal.php'; spl_autoload_register('load_class'); function load_class($name) {}`,
  });
  const flagged = outcome.result.refs.filter((ref) => ref.meta?.class_loading);
  assert.deepEqual(
    flagged.map((ref) => ref.name),
    ['require', 'spl_autoload_register'],
  );
  assert.ok(flagged.every((ref) => (ref.meta!.class_loading as { unresolved: boolean }).unresolved));
});
