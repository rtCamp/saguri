import { describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';

import { buildTools, toolsByName } from '@saguri/tools';
import { buildRegistry } from '@saguri/registry/packs';

import { VALUE_FLAGS, parseArgs, run } from './index.ts';
import { help, toolArgs, toolFlagNames, usage } from './tools.ts';

const tools = buildTools(buildRegistry());
const byName = toolsByName(tools);
const tool = (name: string) => {
  const found = byName.get(name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
};

const flags = (...pairs: [string, string | true][]) => new Map(pairs);

describe('tool subcommands', () => {
  test('every tool parameter is a value flag in the parser', () => {
    // The failure this pins is silent, not loud: a parameter missing from
    // VALUE_FLAGS makes `--limit 5` parse as {limit: true} with 5 left over as
    // a positional, so the tool runs with a default limit and an extra
    // argument rather than reporting anything.
    const missing = [...toolFlagNames(tools)].filter((f) => !VALUE_FLAGS.has(f));
    expect(missing).toEqual([]);
  });

  test('a single prose parameter takes the whole rest of the line', () => {
    expect(toolArgs(tool('context_pack'), ['change', 'how', 'revisions', 'save'], flags())).toEqual({
      query: 'change how revisions save',
    });
  });

  test('two required parameters fill positionally, in schema order', () => {
    expect(toolArgs(tool('path_between'), ['a', 'b'], flags())).toEqual({ from: 'a', to: 'b' });
  });

  test('numbers are coerced, and a non-number is refused', () => {
    expect(toolArgs(tool('callers'), ['x'], flags(['limit', '5']))).toEqual({ symbol: 'x', limit: 5 });
    expect(() => toolArgs(tool('callers'), ['x'], flags(['limit', 'abc']))).toThrow(/must be a number/);
  });

  test('snake_case and dashed spellings reach the same parameter', () => {
    expect(toolArgs(tool('callers'), ['x'], flags(['min-confidence', '0.9'])).min_confidence).toBe(0.9);
    expect(toolArgs(tool('callers'), ['x'], flags(['min_confidence', '0.9'])).min_confidence).toBe(0.9);
  });

  test('an array parameter is passed through for the tool to split', () => {
    expect(toolArgs(tool('callers'), ['x'], flags(['provenance', 'first_party,platform'])).provenance).toBe(
      'first_party,platform',
    );
  });

  test('a flag with no value is refused rather than sent as true', () => {
    expect(() => toolArgs(tool('callers'), ['x'], flags(['limit', true]))).toThrow(/needs a value/);
  });

  test('a misspelled flag names the ones that exist', () => {
    expect(() => toolArgs(tool('callers'), ['x'], flags(['limt', '3']))).toThrow(
      /unknown option "--limt".*--min-confidence/s,
    );
  });

  test('global flags are not tool parameters and do not trip the check', () => {
    expect(toolArgs(tool('status'), [], flags(['json', true], ['repo', '/tmp']))).toEqual({});
  });

  test('a missing required parameter reports the usage line', () => {
    expect(() => toolArgs(tool('callers'), [], flags())).toThrow(/callers needs <symbol>/);
  });

  test('an all-optional tool runs with nothing given', () => {
    expect(toolArgs(tool('find_entity'), [], flags())).toEqual({});
  });

  test('usage and help name every parameter', () => {
    expect(usage(tool('callers'))).toBe(
      'callers <symbol> [--limit n] [--min-confidence n] [--provenance a,b]',
    );
    expect(help(tool('callers'))).toContain('--provenance');
  });

  test('the parser keeps a tool argument positional', () => {
    const a = parseArgs(['callers', 'some_function', '--limit', '3', '--json']);
    expect(a.command).toBe('callers');
    expect(a.positional).toEqual(['some_function']);
    expect(a.flags.get('limit')).toBe('3');
  });

  test('tools lists the surface, and an unknown command is still unknown', async () => {
    expect(await run(['tools', '--json'])).toBe(0);
    expect(await run(['nonsense'])).toBe(2);
  });

  test('--help on a tool needs no index', async () => {
    expect(await run(['callers', '--help'])).toBe(0);
  });
});
