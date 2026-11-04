import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';
import { reindexSearch } from '@saguri/query';

import { buildCommands, buildTools, toolsByName } from './index.ts';
import { formatResult } from '../../cli/src/output.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** The audit's shape: a method that only wires callbacks, and a bootstrap that calls it. */
const FIXTURE = {
  'assets.php': `<?php
class Assets {
  public function boot() { $this->register_hooks(); }
  public function register_hooks() {
    add_action('wp_enqueue_scripts', [$this, 'enqueue'], 20);
    add_filter('script_loader_tag', [$this, 'defer'], 10, 2);
    add_action('admin_notices', 'missing_notice_callback');
    remove_action('wp_head', 'wp_generator');
  }
  public function enqueue() { wp_enqueue_script('app'); }
  public function defer($tag) { return $tag; }
}`,
};

async function build() {
  const root = mkdtempSync(join(tmpdir(), 'sgr-registrations-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(FIXTURE)) writeFileSync(join(root, path), content);
  const db = GraphDb.open({ path: ':memory:', root });
  const registry = buildRegistry();
  await index({ root, db, registry });
  resolve({ db });
  for (const pack of registry.packs()) for (const pass of pack.passes ?? []) (pass.run as (c: unknown) => unknown)({ db });
  reindexSearch(db);
  const tools = toolsByName([...buildTools(registry), ...buildCommands(registry)]);
  const run = (name: string, args: Record<string, unknown>) => tools.get(name)!.run(db, args) as any;
  return { db, run };
}

const summary = (items: any[]) => items.map((r) => `${r.role} ${r.hook} ${r.callbackQname ?? r.callback} ${r.priority}`).sort();

test('refs --callees answers what a method registers, with hook, callback, priority and site', async () => {
  const { db, run } = await build();
  try {
    const out = run('refs', { symbol: 'Assets::register_hooks', callees: true });
    assert.deepEqual(summary(out.registrations), [
      'listens admin_notices missing_notice_callback 10',
      'listens script_loader_tag Assets::defer 10',
      'listens wp_enqueue_scripts Assets::enqueue 20',
      'removes wp_head wp_generator 10',
    ]);
    const enqueue = out.registrations.find((r: any) => r.hook === 'wp_enqueue_scripts');
    assert.equal(enqueue.hookKind, 'action');
    assert.equal(enqueue.callbackQname, 'Assets::enqueue');
    assert.equal(enqueue.callback, '$this::enqueue');
    assert.equal(enqueue.callbackPath, 'assets.php');
    assert.equal(enqueue.resolution, 'local');
    assert.deepEqual({ path: enqueue.path, line: enqueue.line }, { path: 'assets.php', line: 5 });
    const missing = out.registrations.find((r: any) => r.hook === 'admin_notices');
    assert.equal(missing.callbackId, null);
    assert.equal(missing.resolution, 'unresolved');
    assert.equal(out.registrationsTotal, 4);
    assert.equal(out.registrationsTruncated, false);
    // Existing fields are unchanged: registrations are additive.
    assert.ok(Array.isArray(out.items));
    assert.equal(typeof out.truncated, 'boolean');
    assert.equal(typeof out.total, 'number');
    // The agent-facing callees tool carries the same answer.
    assert.deepEqual(summary(run('callees', { symbol: 'Assets::register_hooks' }).registrations), summary(out.registrations));
  } finally { db.close(); }
});

test('refs callers stays as it was; registrations belong to the outgoing direction', async () => {
  const { db, run } = await build();
  try {
    const out = run('refs', { symbol: 'Assets::register_hooks' });
    assert.equal(out.registrations, undefined);
  } finally { db.close(); }
});

test('registrations are bounded by the callee limit and say when they were cut', async () => {
  const { db, run } = await build();
  try {
    const out = run('refs', { symbol: 'Assets::register_hooks', callees: true, limit: 2 });
    assert.equal(out.registrations.length, 2);
    assert.equal(out.registrationsTotal, 4);
    assert.equal(out.registrationsTruncated, true);
  } finally { db.close(); }
});

test('trace reports registrations made anywhere along the traced flow', async () => {
  const { db, run } = await build();
  try {
    const out = run('trace', { symbol: 'Assets::boot' });
    assert.ok(out.items.some((item: any) => item.qname === 'Assets::register_hooks'));
    const enqueue = out.registrations.find((r: any) => r.hook === 'wp_enqueue_scripts');
    assert.equal(enqueue.registeredByQname, 'Assets::register_hooks');
    assert.equal(out.registrationsTotal, 4);
    assert.equal(run('trace', { symbol: 'Assets::enqueue', up: true }).registrations, undefined);
  } finally { db.close(); }
});

test('text output lists registrations so the default CLI answer shows them too', async () => {
  const { db, run } = await build();
  try {
    const refs = formatResult(run('refs', { symbol: 'Assets::register_hooks', callees: true }), { json: false }).text;
    assert.match(refs, /Registrations: 4/);
    assert.match(refs, /listens action wp_enqueue_scripts -> Assets::enqueue \(assets\.php:10\) priority=20 at assets\.php:5/);
    assert.match(refs, /missing_notice_callback .*resolution=unresolved/);
    const traced = formatResult(run('trace', { symbol: 'Assets::boot' }), { json: false }).text;
    assert.match(traced, /wp_enqueue_scripts -> Assets::enqueue .*by Assets::register_hooks/);
    const json = JSON.parse(formatResult(run('refs', { symbol: 'Assets::register_hooks', callees: true }), { json: true }).text);
    assert.equal(json.registrations.length, 4);
  } finally { db.close(); }
});

test('many registrations never crowd the relations out of the response budget', () => {
  const registration = (i: number) => ({ registeredBy: 'owner0123456789', registeredByQname: 'Plugin\\Assets::register_hooks', role: 'listens',
    hook: `some_long_hook_name_${i}`, hookId: `hook${i}`, hookKind: 'action', framework: 'x', pattern: false, callback: `$this::handler_${i}`,
    callbackId: `cb${i}`, callbackQname: `Plugin\\Assets::handler_${i}`, callbackPath: 'inc/classes/class-assets.php', callbackLine: 100 + i,
    priority: 10, resolution: 'local', external: false, confidence: 1, path: 'inc/classes/class-assets.php', line: 20 + i });
  const items = Array.from({ length: 5 }, (_, i) => ({ id: `id${i}`, qname: `Fn${i}`, kind: 'method', path: 'a.php', line: i, type: 'calls', confidence: 1, provenance: 'first_party', callSites: [] }));
  const value = { items, truncated: false, total: 5, registrations: Array.from({ length: 60 }, (_, i) => registration(i)), registrationsTotal: 60, registrationsTruncated: false };
  const text = formatResult(value, { json: false }).text;
  assert.match(text, /Fn4/);
  assert.match(text, /Registrations: \d+ of 60/);
  assert.match(text, /Registrations truncated/);
  const json = JSON.parse(formatResult(value, { json: true }).text);
  assert.equal(json.items.length, 5);
  assert.ok(json.registrations.length > 0 && json.registrations.length < 60);
  assert.equal(json.registrationsTruncated, true);
  assert.equal(json.registrationsTotal, 60);
  // Small sets pass through untouched.
  const small = JSON.parse(formatResult({ ...value, registrations: value.registrations.slice(0, 2), registrationsTotal: 2 }, { json: true }).text);
  assert.equal(small.registrations.length, 2);
  assert.equal(small.registrationsTruncated, false);
});

test('an ambiguous callback target is not presented as resolved', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-registrations-'));
  dirs.push(root);
  writeFileSync(join(root, 'a.php'), `<?php
class First { public function handle() {} }
class Second { public function handle() {} }
function wire($obj) { add_action('init', [$obj, 'handle']); }`);
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    const registry = buildRegistry();
    await index({ root, db, registry });
    resolve({ db });
    for (const pack of registry.packs()) for (const pass of pack.passes ?? []) (pass.run as (c: unknown) => unknown)({ db });
    const tools = toolsByName(buildCommands(registry));
    const [registration] = (tools.get('refs')!.run(db, { symbol: 'wire', callees: true }) as any).registrations;
    assert.equal(registration.hook, 'init');
    assert.equal(registration.callback, '$obj::handle');
    assert.ok(registration.callbackConfidence < 0.5, `callback confidence ${registration.callbackConfidence}`);
    assert.equal(registration.callbackId, null);
    assert.equal(registration.callbackQname, null);
    assert.equal(registration.resolution, 'ambiguous');
  } finally { db.close(); }
});

test('registrations never stop a cursor from advancing through the relations', () => {
  const sites = Array.from({ length: 5 }, (_, i) => ({ path: 'inc/classes/class-assets.php', line: 10 + i, col: 4 }));
  const items = Array.from({ length: 3 }, (_, i) => ({ id: `id${i}`, qname: `Plugin\\Assets::helper_${i}`, kind: 'method', path: 'inc/classes/class-assets.php', line: i, type: 'calls', confidence: 1, provenance: 'first_party', callSites: sites }));
  const registration = { registeredBy: 'owner0123456789', registeredByQname: 'Plugin\\Assets::register_hooks', role: 'listens', hook: 'init', hookId: 'hook0',
    hookKind: 'action', framework: 'x', pattern: false, callback: '$this::boot', callbackId: 'cb0', callbackQname: 'Plugin\\Assets::boot', callbackConfidence: 1,
    callbackPath: 'inc/classes/class-assets.php', callbackLine: 3, priority: 10, resolution: 'local', external: false, confidence: 1, path: 'inc/classes/class-assets.php', line: 5 };
  const value = { items, truncated: false, total: 3, registrations: [registration], registrationsTotal: 1, registrationsTruncated: false };
  for (const json of [true, false]) {
    let cursor: string | undefined;
    const seen: string[] = [];
    for (let page = 0; page < 10; page++) {
      const text = formatResult(value, { json, budget: 400, ...(cursor ? { cursor } : {}) }).text;
      if (json) {
        const parsed = JSON.parse(text);
        seen.push(...parsed.items.map((item: any) => item.id));
        cursor = parsed.cursor ?? undefined;
      } else {
        seen.push(...[...text.matchAll(/id=(id\d)/g)].map((match) => match[1]!));
        cursor = /cursor=([A-Za-z0-9_-]+)/.exec(text)?.[1];
      }
      if (!cursor) break;
    }
    assert.deepEqual(seen, ['id0', 'id1', 'id2'], json ? 'json' : 'text');
  }
});
