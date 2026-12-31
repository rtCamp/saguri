import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve, type PlatformDeclarations } from '@saguri/resolve';

import {
  blindSpots,
  callees,
  classifyUnresolved,
  lookup,
  unresolvedBreakdown,
  type Vocabulary,
} from './index.ts';
import { trace } from './traversal.ts';

const host: PlatformDeclarations = {
  id: 'host',
  label: 'Host',
  language: 'php',
  version: '1',
  markers: ['host_hook'],
  declarations: () =>
    new Map([
      ['host_hook', 'function'],
      ['host_escape', 'function'],
      ['host_url', 'function'],
      ['Host_Error', 'class'],
    ]),
};
const vocabulary: Vocabulary = new Map([
  ['php', { builtins: new Set(['strtoupper']), globals: new Set<string>() }],
]);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function plugin() {
  const root = mkdtempSync(join(tmpdir(), 'sgr-platform-query-'));
  dirs.push(root);
  writeFileSync(
    join(root, 'plugin.php'),
    `<?php
host_hook( 'init', 'render' );
function render( $t ) {
  echo host_escape( helper( $t ) );
  echo host_escape( host_url( $t ) );
  return new Host_Error( 'x' );
}
function helper( $t ) { return strtoupper( $t ) . missing_everywhere(); }
`,
  );
  const db = GraphDb.open({ path: ':memory:', root });
  await index({ root, db, registry: buildRegistry() });
  resolve({ db, platforms: [host] });
  return db;
}

describe('platform leaves', () => {
  test('the blind-spot tiers count platform calls apart from real gaps', async () => {
    const db = await plugin();
    const breakdown = unresolvedBreakdown(db, vocabulary);
    // host_hook, host_escape x2, host_url, Host_Error.
    expect(breakdown.platform).toBe(5);
    expect(breakdown.undeclared).toBe(1);
    expect(breakdown.builtin).toBe(1);
    expect(
      blindSpots(db, vocabulary, { category: 'platform' })
        .items.map((row) => row.name)
        .sort(),
    ).toEqual(['Host_Error', 'host_escape', 'host_hook', 'host_url']);
    expect(classifyUnresolved(vocabulary, 'php', 'host_escape', null, null, true, null, 'host_escape')).toBe(
      'platform',
    );
  });

  test('a trace ends at the platform calls instead of stopping silently', async () => {
    const db = await plugin();
    const result = trace(db, lookup(db, 'render')!);
    expect(result.items.map((node) => [node.qname, node.kind, node.provenance, node.via])).toEqual([
      ['render', 'function', 'first_party', null],
      ['helper', 'function', 'first_party', 'calls'],
      ['Host_Error', 'class', 'platform', 'platform'],
      ['host_escape', 'function', 'platform', 'platform'],
      ['host_url', 'function', 'platform', 'platform'],
    ]);
    expect(result.items.find((node) => node.qname === 'host_escape')!.id).toBe('platform:host:host_escape');
    expect(result.truncated).toBe(false);
  });

  test('leaves never take a first-party node from a capped trace', async () => {
    const db = await plugin();
    const capped = trace(db, lookup(db, 'render')!, { limit: 2 });
    expect(
      capped.items.filter((node) => node.provenance === 'first_party').map((node) => node.qname),
    ).toEqual(['render', 'helper']);
    const one = trace(db, lookup(db, 'render')!, { limit: 1 });
    expect(one.items.filter((node) => node.provenance === 'platform').length).toBe(1);
    expect(one.diagnostics.omitted.nodes).toBe(3);
  });

  test("callees list platform leaves after this repository's own, and a provenance filter can drop them", async () => {
    const db = await plugin();
    const id = lookup(db, 'render')!;
    const all = callees(db, id);
    expect(all.items.map((item) => [item.qname, item.type, item.provenance])).toEqual([
      ['helper', 'calls', 'first_party'],
      ['host_escape', 'calls', 'platform'],
      ['Host_Error', 'constructs', 'platform'],
      ['host_url', 'calls', 'platform'],
    ]);
    expect(all.items[1]!.callSites.map((site) => site.line)).toEqual([4, 5]);
    expect(callees(db, id, { provenance: ['first_party'] }).items.map((item) => item.qname)).toEqual([
      'helper',
    ]);
    expect(callees(db, id, { provenance: ['platform'] }).items.length).toBe(3);
    expect(callees(db, id, { types: ['constructs'] }).items.map((item) => item.qname)).toEqual([
      'Host_Error',
    ]);
  });
});
