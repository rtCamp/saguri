import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { buildTools } from '@saguri/mcp';
import { buildRegistry } from '@saguri/registry/packs';

import { VERSION } from './index.ts';

/**
 * The skill is the whole integration for v1: an agent gets a binary and this
 * file, and nothing else tells it what to type. A command named there that the
 * binary does not have is not a documentation bug, it is the agent's first
 * attempt failing with "unknown command" and no way to recover -- so the two
 * are pinned together here.
 */

const SKILL = join(import.meta.dir, '..', '..', '..', 'skills', 'saguri', 'SKILL.md');

const HAND_WRITTEN = ['init', 'index', 'query', 'tools', 'mcp', 'viz', 'doctor', 'version', 'help'];

describe('the saguri skill', () => {
  const text = readFileSync(SKILL, 'utf8');
  const commands = new Set([...HAND_WRITTEN, ...buildTools(buildRegistry()).map((t) => t.name)]);

  test('names only commands the binary has', () => {
    const named = [...text.matchAll(/\bsgr ([a-z_][a-z_-]*)/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(5);
    expect([...new Set(named.filter((c) => !commands.has(c)))]).toEqual([]);
  });

  test('names every tool, so none is invisible to an agent', () => {
    // `sgr tools` lists them at runtime, but an agent that never runs it still
    // has to be able to reach every tool from the skill alone.
    const missing = buildTools(buildRegistry())
      .map((t) => t.name)
      .filter((name) => !text.includes(name));
    expect(missing).toEqual([]);
  });

  test('has the frontmatter a harness needs to load it', () => {
    expect(text.startsWith('---\n')).toBe(true);
    const front = text.slice(4, text.indexOf('\n---', 4));
    expect(front).toContain('name: saguri');
    expect(/description: \S/.test(front)).toBe(true);
  });

  test('the plugin manifest points at this repository at this version', () => {
    const plugin = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', '..', '.claude-plugin', 'plugin.json'), 'utf8'));
    expect(plugin.name).toBe('saguri');
    expect(plugin.version).toBe(VERSION);
    const market = JSON.parse(
      readFileSync(join(import.meta.dir, '..', '..', '..', '.claude-plugin', 'marketplace.json'), 'utf8'),
    );
    expect(market.plugins.map((p: { name: string }) => p.name)).toContain('saguri');
  });
});
