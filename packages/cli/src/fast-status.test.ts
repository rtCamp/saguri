import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logCommand } from './fast-status.ts';

test('counting a command survives a usage file that was cut short', () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-usage-'));
  const directory = join(root, '.saguri'),
    path = join(directory, 'usage.json');
  try {
    mkdirSync(directory);
    writeFileSync(path, '{"structural');
    logCommand(root, 'brief');
    logCommand(root, 'brief');
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).tool_calls, 2);
    assert.deepEqual(readdirSync(directory).sort(), ['usage.json', 'usage.ndjson']);
  } finally {
    rmSync(root, { recursive: true });
  }
});
