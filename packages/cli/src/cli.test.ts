import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';

import { VERSION, parseArgs, run } from './index.ts';

describe('parseArgs', () => {
  test('splits command, positionals, and flags', () => {
    const a = parseArgs(['index', './repo', '--local', '--json']);
    expect(a.command).toBe('index');
    expect(a.positional).toEqual(['./repo']);
    expect(a.flags.get('local')).toBe(true);
    expect(a.flags.get('json')).toBe(true);
  });

  test('a boolean flag does not swallow the path after it', () => {
    // The bug this guards: every flag used to consume the next token, so
    // `--local /some/path` set local='/some/path' and left no positional --
    // the flag became a no-op and the wrong tree got indexed, successfully.
    const a = parseArgs(['index', '--local', './repo']);
    expect(a.positional).toEqual(['./repo']);
    expect(a.flags.get('local')).toBe(true);

    const b = parseArgs(['index', '--json', '--no-resolve', './repo']);
    expect(b.positional).toEqual(['./repo']);
    expect(b.flags.get('json')).toBe(true);
    expect(b.flags.get('no-resolve')).toBe(true);
  });

  test('an unknown flag is boolean, so it cannot eat an argument either', () => {
    const a = parseArgs(['index', '--wat', './repo']);
    expect(a.positional).toEqual(['./repo']);
    expect(a.flags.get('wat')).toBe(true);
  });

  test('supports --key=value and --key value', () => {
    expect(parseArgs(['viz', '--port=4000']).flags.get('port')).toBe('4000');
    expect(parseArgs(['viz', '--port', '4000']).flags.get('port')).toBe('4000');
  });

  test('defaults to help with no arguments', () => {
    expect(parseArgs([]).command).toBe('help');
  });
});

describe('run', () => {
  test('version exits clean', async () => {
    expect(await run(['version'])).toBe(0);
  });

  test('help exits clean', async () => {
    expect(await run(['help'])).toBe(0);
  });

  test('unknown command exits 2', async () => {
    expect(await run(['nonsense'])).toBe(2);
  });

  test('doctor passes on a fresh install', async () => {
    expect(await run(['doctor', '--json'])).toBe(0);
  });

  test('version is the root package version', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(VERSION).toBe(
      JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version,
    );
  });
});
