import { describe, expect, test } from 'bun:test';

import { VERSION, parseArgs, run } from './index.ts';

describe('parseArgs', () => {
  test('splits command, positionals, and flags', () => {
    const a = parseArgs(['index', './repo', '--local', '--json']);
    expect(a.command).toBe('index');
    expect(a.positional).toEqual(['./repo']);
    expect(a.flags.get('local')).toBe(true);
    expect(a.flags.get('json')).toBe(true);
  });

  test('supports --key=value and --key value', () => {
    expect(parseArgs(['install', '--harness=codex']).flags.get('harness')).toBe('codex');
    expect(parseArgs(['install', '--harness', 'codex']).flags.get('harness')).toBe('codex');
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

  test('unimplemented commands name their milestone rather than failing opaquely', async () => {
    await expect(run(['index'])).rejects.toThrow(/M1/);
    await expect(run(['mcp'])).rejects.toThrow(/M4/);
    await expect(run(['viz'])).rejects.toThrow(/M5/);
  });

  test('version is a plain semver', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
