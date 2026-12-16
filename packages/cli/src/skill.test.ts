import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';

import { buildCommands } from '@saguri/tools';
import { buildRegistry } from '@saguri/registry/packs';

import { SKILL, installSkill } from './skill.ts';

/**
 * The skill is the whole integration for v1: an agent gets a binary and this
 * file, and nothing else tells it what to type. A command named there that the
 * binary does not have is not a documentation bug, it is the agent's first
 * attempt failing with "unknown command" and no way to recover -- so the two
 * are pinned together here.
 */

const SOURCE = join(import.meta.dirname, '..', '..', '..', 'skills', 'saguri', 'SKILL.md');

const HAND_WRITTEN = ['init', 'index', 'query', 'tools', 'skill', 'viz', 'doctor', 'version', 'help'];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'sgr-skill-'));
  dirs.push(d);
  return d;
};

describe('the saguri skill', () => {
  // Read from the constant the binary carries, not from disk: a test that
  // passes against a file the binary does not ship proves nothing.
  const text = SKILL;
  const commands = new Set([...HAND_WRITTEN, ...buildCommands(buildRegistry()).map((t) => t.name)]);

  test('names only commands the binary has', () => {
    const named = [...text.matchAll(/\bsgr ([a-z_][a-z_-]*)/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(5);
    expect([...new Set(named.filter((c) => !commands.has(c)))]).toEqual([]);
  });

  test('names every tool, so none is invisible to an agent', () => {
    // `sgr tools` lists them at runtime, but an agent that never runs it still
    // has to be able to reach every tool from the skill alone.
    const missing = buildCommands(buildRegistry())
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

  test('the embedded copy is the file checked in beside the code', () => {
    // The import is what puts the skill inside a compiled binary; if it ever
    // drifts from the source, `sgr skill install` ships a stale document.
    expect(text).toBe(readFileSync(SOURCE, 'utf8'));
  });
});

describe('sgr skill install', () => {
  test('writes where both harness families look', () => {
    const cwd = temp();
    const written = installSkill({ cwd });

    expect(written).toEqual([
      join(cwd, '.claude', 'skills', 'saguri', 'SKILL.md'),
      join(cwd, '.agents', 'saguri', 'SKILL.md'),
    ]);
    for (const file of written) expect(readFileSync(file, 'utf8')).toBe(SKILL);
  });

  test('--dir writes there and nowhere else', () => {
    const cwd = temp();
    const written = installSkill({ cwd, dir: join(cwd, 'elsewhere') });

    expect(written).toEqual([join(cwd, 'elsewhere', 'saguri', 'SKILL.md')]);
    expect(readdirSync(cwd)).toEqual(['elsewhere']);
  });

  test('re-running overwrites in place rather than accumulating', () => {
    // A stale skill naming a command the binary dropped is the failure this
    // command exists to repair, so a second run must be a clean overwrite.
    const cwd = temp();
    const first = installSkill({ cwd });
    writeFileSync(first[0]!, 'stale');
    const second = installSkill({ cwd });

    expect(second).toEqual(first);
    expect(readFileSync(first[0]!, 'utf8')).toBe(SKILL);
    expect(readdirSync(cwd).sort()).toEqual(['.agents', '.claude']);
  });
});
