import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';
import { reindexSearch } from '@saguri/query';

import { buildTools, toolsByName } from './index.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-tools-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  const db = GraphDb.open({ path: ':memory:', root });
  const registry = buildRegistry();
  await index({ root, db, registry });
  resolve({ db });
  for (const pack of registry.packs()) {
    for (const pass of pack.passes ?? []) await (pass.run as (c: unknown) => unknown)({ db });
  }
  reindexSearch(db);
  return { db, tools: buildTools(registry) };
}

type Built = Awaited<ReturnType<typeof build>>;

/** Run a tool the way the CLI does -- straight through `run`, no transport. */
const structured = (b: Built, name: string, args: Record<string, unknown> = {}) => {
  const tool = toolsByName(b.tools).get(name);
  if (!tool) throw new Error(`unknown tool "${name}"`);
  return tool.run(b.db, args);
};

const FIXTURE = {
  'core.php': `<?php
/** Saves a thing. */
function core_save($id) { do_action('thing_saved', $id); return true; }
function core_wrapper($id) { return core_save($id); }`,
  'plugin.php': `<?php
add_action('thing_saved', 'on_saved', 20);
function on_saved($id) {}
function register_stuff() { register_post_type('book', []); }`,
};

describe('the tool surface', () => {
  test('every tool declares an object schema, with its required arguments', async () => {
    const b = await build(FIXTURE);
    for (const tool of b.tools) {
      expect(tool.inputSchema).toHaveProperty('type', 'object');
      expect(typeof tool.description).toBe('string');
    }
    const hook = b.tools.find((t) => t.name === 'resolve_hook')!;
    expect((hook.inputSchema as { required?: string[] }).required).toEqual(['name']);
  });

  test('a bad argument throws a message the agent can act on', async () => {
    // The agent reads this off stderr and retries; an opaque failure it cannot.
    const b = await build(FIXTURE);
    expect(() => structured(b, 'get_symbol', { symbol: 'does_not_exist_anywhere' })).toThrow(
      /no symbol matches/,
    );
  });
});

describe('answers', () => {
  test('search finds a function by name', async () => {
    const b = await build(FIXTURE);
    const out = structured(b, 'search', { query: 'core_save' }) as { items: { qname: string }[] };
    expect(out.items[0]!.qname).toBe('core_save');
  });

  test('get_symbol returns doc and inline source, avoiding a file read', async () => {
    const b = await build(FIXTURE);
    const out = structured(b, 'get_symbol', { symbol: 'core_save' }) as {
      doc: string;
      inlineSource: string;
      callerCount: number;
    };
    expect(out.doc).toBe('Saves a thing.');
    expect(out.inlineSource).toContain('do_action');
    expect(out.callerCount).toBeGreaterThan(0);
  });

  test('callers carries exact call sites', async () => {
    const b = await build(FIXTURE);
    const out = structured(b, 'callers', { symbol: 'core_save' }) as {
      items: { qname: string; callSites: { path: string; line: number }[] }[];
    };
    expect(out.items.map((i) => i.qname)).toContain('core_wrapper');
    expect(out.items[0]!.callSites[0]).toMatchObject({ path: 'core.php' });
  });

  test('resolve_hook connects a fire site to a handler across files', async () => {
    const b = await build(FIXTURE);
    const out = structured(b, 'resolve_hook', { name: 'thing_saved' }) as {
      kind: string;
      firedBy: { qname: string }[];
      handlers: { qname: string; priority: number }[];
    }[];
    expect(out[0]!.kind).toBe('action');
    expect(out[0]!.firedBy.map((f) => f.qname)).toContain('core_save');
    expect(out[0]!.handlers).toMatchObject([{ qname: 'on_saved', priority: 20 }]);
  });

  test('find_entity returns registered framework objects', async () => {
    const b = await build(FIXTURE);
    const out = structured(b, 'find_entity', { kind: 'post_type' }) as { items: { name: string }[] };
    expect(out.items.map((i) => i.name)).toContain('book');
  });

  test('impact_of reaches through a hook, not just direct calls', async () => {
    const b = await build(FIXTURE);
    // on_saved is only reachable from core_save via the hook dispatch edge.
    const out = structured(b, 'impact_of', { symbol: 'on_saved', depth: 3 }) as {
      items: { qname: string }[];
    };
    expect(out.items.length).toBeGreaterThan(0);
  });

  test('context_pack answers in one call and reports its budget', async () => {
    const b = await build(FIXTURE);
    const out = structured(b, 'context_pack', { query: 'core_save thing_saved' }) as {
      symbols: { qname: string; why: string }[];
      hooks: unknown[];
      size: number;
      truncated: boolean;
    };
    expect(out.symbols.length).toBeGreaterThan(0);
    expect(out.symbols.some((s) => s.qname === 'core_save')).toBe(true);
    expect(out.hooks.length).toBeGreaterThan(0);
    expect(out.size).toBeGreaterThan(0);
  });

  test('a tiny budget truncates and says so', async () => {
    const b = await build(FIXTURE);
    const out = structured(b, 'context_pack', { query: 'core', budget: 1 }) as { truncated: boolean };
    // Silent truncation makes an agent reason from a partial answer.
    expect(out.truncated).toBe(true);
  });

  test('status reports freshness', async () => {
    const b = await build(FIXTURE);
    const out = structured(b, 'status') as { symbols: number; stale: boolean; unresolvedRefs: number };
    expect(out.symbols).toBeGreaterThan(0);
    expect(out.stale).toBe(false);
  });

  test('bounded results always declare whether they were cut short', async () => {
    const b = await build(FIXTURE);
    const out = structured(b, 'search', { query: 'core', limit: 1 }) as {
      items: unknown[];
      truncated: boolean;
      total: number;
    };
    expect(out.items).toHaveLength(1);
    expect(typeof out.truncated).toBe('boolean');
    expect(out.total).toBeGreaterThanOrEqual(1);
  });
});
