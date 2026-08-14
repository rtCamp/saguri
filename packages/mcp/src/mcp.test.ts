import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@codegraph/core';
import { index } from '@codegraph/indexer';
import { buildRegistry } from '@codegraph/registry/packs';
import { resolve } from '@codegraph/resolve';
import { reindexSearch } from '@codegraph/query';

import { buildTools, handleRequest } from './index.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'cg-mcp-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  const db = GraphDb.open({ path: ':memory:', root });
  const registry = buildRegistry();
  await index({ root, db, registry });
  resolve({ db });
  for (const pack of registry.packs()) {
    for (const pass of pack.passes ?? []) (pass.run as (c: unknown) => unknown)({ db });
  }
  reindexSearch(db);
  return { db, tools: buildTools(registry) };
}

type Built = Awaited<ReturnType<typeof build>>;

const call = (b: Built, name: string, args: Record<string, unknown> = {}) =>
  handleRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    { db: b.db, version: '0.0.0', tools: b.tools },
  );

const structured = (b: Built, name: string, args: Record<string, unknown> = {}) =>
  (call(b, name, args)!.result as { structuredContent: unknown }).structuredContent;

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

describe('protocol', () => {
  test('initialize reports name, version and tool capability', async () => {
    const b = await build(FIXTURE);
    const res = handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' }, { db: b.db, version: '1.2.3', tools: b.tools });
    expect(res!.result).toMatchObject({
      serverInfo: { name: 'codegraph', version: '1.2.3' },
      capabilities: { tools: {} },
    });
  });

  test('notifications get no response', async () => {
    const b = await build(FIXTURE);
    expect(handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }, { db: b.db, version: '0', tools: b.tools })).toBeNull();
  });

  test('an unknown method is a protocol error', async () => {
    const b = await build(FIXTURE);
    const res = handleRequest({ jsonrpc: '2.0', id: 9, method: 'nope' }, { db: b.db, version: '0', tools: b.tools });
    expect(res!.error?.code).toBe(-32601);
  });

  test('every tool advertises a schema with its required arguments', async () => {
    const b = await build(FIXTURE);
    const res = handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { db: b.db, version: '0', tools: b.tools });
    const tools = (res!.result as { tools: { name: string; inputSchema: { required?: string[] } }[] }).tools;
    expect(tools.length).toBe(b.tools.length);
    for (const tool of tools) expect(tool.inputSchema).toHaveProperty('type', 'object');
    expect(tools.find((t) => t.name === 'resolve_hook')!.inputSchema.required).toEqual(['name']);
  });

  test('a bad argument returns a readable tool error, not a protocol error', async () => {
    // The model can read and retry from this; a JSON-RPC error it cannot.
    const b = await build(FIXTURE);
    const res = call(b, 'get_symbol', { symbol: 'does_not_exist_anywhere' });
    expect(res!.error).toBeUndefined();
    const result = res!.result as { isError: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('no symbol matches');
  });
});

describe('tools', () => {
  test('search finds a function by name', async () => {
    const b = await build(FIXTURE);
    const out = structured(b, 'search', { query: 'core_save' }) as { items: { qname: string }[] };
    expect(out.items[0]!.qname).toBe('core_save');
  });

  test('get_symbol returns doc and inline source, avoiding a file read', async () => {
    const b = await build(FIXTURE);
    const out = structured(b, 'get_symbol', { symbol: 'core_save' }) as {
      doc: string; inlineSource: string; callerCount: number;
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
      kind: string; firedBy: { qname: string }[]; handlers: { qname: string; priority: number }[];
    }[];
    expect(out[0]!.kind).toBe('action');
    expect(out[0]!.firedBy.map((f) => f.qname)).toContain('core_save');
    expect(out[0]!.handlers).toEqual([
      expect.objectContaining({ qname: 'on_saved', priority: 20 }),
    ]);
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
      symbols: { qname: string; why: string }[]; hooks: unknown[]; size: number; truncated: boolean;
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
      items: unknown[]; truncated: boolean; total: number;
    };
    expect(out.items).toHaveLength(1);
    expect(typeof out.truncated).toBe('boolean');
    expect(out.total).toBeGreaterThanOrEqual(1);
  });
});
