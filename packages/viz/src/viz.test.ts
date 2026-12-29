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

import { buildApi, handle } from './server.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build() {
  const root = mkdtempSync(join(tmpdir(), 'sgr-viz-'));
  dirs.push(root);
  writeFileSync(
    join(root, 'core.php'),
    `<?php
function core_run() { do_action('ready'); }
function helper() { core_run(); undefined_builtin_thing(); sprintf('%s', 1); }`,
  );
  writeFileSync(
    join(root, 'plugin.php'),
    `<?php
add_action('ready', 'on_ready', 5);
function on_ready() {}`,
  );

  const db = GraphDb.open({ path: ':memory:', root });
  const registry = buildRegistry();
  await index({ root, db, registry });
  resolve({ db });
  for (const pack of registry.packs()) {
    for (const pass of pack.passes ?? []) await (pass.run as (c: unknown) => unknown)({ db });
  }
  reindexSearch(db);
  return { api: buildApi(db, registry), db, registry };
}

const get = async (api: ReturnType<typeof buildApi>, path: string) => {
  const res = handle(new Request(`http://localhost${path}`), api);
  return { status: res.status, body: await res.json() };
};

describe('api', () => {
  test('serves the page at the root', async () => {
    const { api } = await build();
    const res = handle(new Request('http://localhost/'), api);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('<canvas');
  });

  test('kinds includes pack-contributed edge types with their colours', async () => {
    // A colour table hardcoded in the client would render a new edge type from
    // an extension as nothing. Here the client reads the registry.
    const { api } = await build();
    const { body } = await get(api, '/api/kinds');
    const edges = (body as { edges: { id: string; color: string }[] }).edges;
    const dispatch = edges.find((e) => e.id === 'wp:dispatches');
    expect(dispatch).toBeTruthy();
    expect(dispatch!.color).toMatch(/^#/);
    expect((body as { frameworks: { label: string }[] }).frameworks[0]!.label).toBe('WordPress');
  });

  test('status reports counts and freshness', async () => {
    const { api } = await build();
    const { body } = await get(api, '/api/status');
    expect((body as { symbols: number }).symbols).toBeGreaterThan(0);
    expect((body as { stale: boolean }).stale).toBe(false);
  });

  test('search returns bounded hits', async () => {
    const { api } = await build();
    const { body } = await get(api, '/api/search?q=core_run&limit=5');
    expect((body as { items: { qname: string }[] }).items[0]!.qname).toBe('core_run');
  });

  test('node returns the symbol with its callers and callees', async () => {
    const { api, db } = await build();
    const id = db.db.query<{ id: string }, []>(`SELECT id FROM symbols WHERE qname='core_run'`).get()!.id;
    const { body } = await get(api, `/api/node/${id}`);
    const d = body as { symbol: { qname: string }; callers: { items: unknown[] } };
    expect(d.symbol.qname).toBe('core_run');
    expect(d.callers.items.length).toBeGreaterThan(0);
  });

  test('a missing node is a 404, not an empty success', async () => {
    const { api } = await build();
    const { status } = await get(api, '/api/node/nope');
    expect(status).toBe(404);
  });

  test('subgraph around a hook includes its handlers and the dispatch edges', async () => {
    const { api, db } = await build();
    const id = db.db.query<{ id: string }, []>(`SELECT id FROM entities WHERE name='ready'`).get()!.id;
    const { body } = await get(api, `/api/subgraph/${id}?depth=2&min_confidence=0.5`);
    const g = body as { nodes: { qname: string }[]; edges: { type: string }[] };
    expect(g.edges.some((e) => e.type === 'wp:dispatches')).toBe(true);
    expect(g.nodes.some((n) => n.qname === 'on_ready')).toBe(true);
  });

  test('hooks are ranked by handler count', async () => {
    const { api } = await build();
    const { body } = await get(api, '/api/hooks?limit=10');
    const rows = body as { name: string; handlers: number }[];
    expect(rows[0]!.name).toBe('ready');
    expect(rows[0]!.handlers).toBe(1);
  });

  test('blind spots expose what no pack could resolve', async () => {
    // Unresolved references are kept, so there is something to show.
    const { api } = await build();
    const { body } = await get(api, '/api/blind-spots?limit=10');
    const res = body as { items: { name: string }[]; breakdown: { total: number } };
    expect(res.items.map((r) => r.name)).toContain('undefined_builtin_thing');
    expect(res.breakdown.total).toBeGreaterThan(0);
  });

  test('unresolved names are split by why they did not resolve', async () => {
    // Three different answers, and only the last is the packs falling short:
    // `sprintf` is the language, `undefined_builtin_thing` is declared nowhere
    // in this repository, and a name that IS declared here but went unresolved
    // would be the one worth working on.
    const { api } = await build();
    const namesIn = async (category: string) => {
      const { body } = await get(api, `/api/blind-spots?limit=50&category=${category}`);
      return (body as { items: { name: string }[] }).items.map((r) => r.name);
    };

    expect(await namesIn('builtin')).toContain('sprintf');
    expect(await namesIn('undeclared')).toContain('undefined_builtin_thing');
    expect(await namesIn('unknown')).not.toContain('undefined_builtin_thing');
  });

  test('an unknown route is a 404', async () => {
    const { api } = await build();
    expect((await get(api, '/api/nonsense')).status).toBe(404);
  });
});
