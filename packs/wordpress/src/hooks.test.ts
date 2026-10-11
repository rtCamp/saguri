import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';
import { resolveHook, lookup, shortestPath } from '@saguri/query';

import { runHookPass } from './hooks.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-wp-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  const db = GraphDb.open({ path: ':memory:', root });
  await index({ root, db, registry: buildRegistry() });
  resolve({ db });
  const pass = runHookPass(db);
  return { db, pass };
}

/** Handlers of a hook, as the graph reports them. */
const handlers = (db: GraphDb, kind: string, name: string) =>
  db.db
    .query<{ qname: string; priority: number }, [string, string]>(
      `SELECT s.qname, json_extract(e.meta,'$.priority') AS priority
         FROM entities en
         JOIN edges e   ON e.src = en.id AND e.type = 'wp:dispatches'
         JOIN symbols s ON s.id = e.dst
        WHERE en.kind = ? AND en.name = ?
        ORDER BY priority, s.qname`,
    )
    .all(kind, name);

const firedBy = (db: GraphDb, name: string) =>
  db.db
    .query<{ qname: string }, [string]>(
      `SELECT s.qname FROM entities en
         JOIN edges e   ON e.dst = en.id AND e.type = 'wp:fires'
         JOIN symbols s ON s.id = e.src
        WHERE en.name = ? ORDER BY s.qname`,
    )
    .all(name)
    .map((r) => r.qname);

const entity = (db: GraphDb, kind: string, name: string) =>
  db.db
    .query<{ id: string; meta: string }, [string, string]>(
      `SELECT id, meta FROM entities WHERE kind = ? AND name = ?`,
    )
    .get(kind, name);

describe('hook graph', () => {
  test('a fire site and a handler in different files are connected', async () => {
    // The capability the project exists for, and the one prototype cannot express.
    const { db } = await build({
      'core.php': `<?php function core_run() { do_action('my_hook'); }`,
      'plugin.php': `<?php
add_action('my_hook', 'my_handler');
function my_handler() {}`,
    });
    expect(firedBy(db, 'my_hook')).toContain('core_run');
    expect(handlers(db, 'action', 'my_hook').map((h) => h.qname)).toContain('my_handler');
  });

  test('a top-level registration in a bootstrap file is not lost', async () => {
    // 1131 of 1636 registrations in WordPress core are written at top level,
    // outside any declaration. Prototype drops every one of them.
    const { db } = await build({
      'plugin.php': `<?php
add_action('init', 'boot');
function boot() {}`,
    });
    expect(handlers(db, 'action', 'init').map((h) => h.qname)).toEqual(['boot']);
  });

  test('handler priority is recorded and orderable', async () => {
    const { db } = await build({
      'p.php': `<?php
add_action('init', 'late', 99);
add_action('init', 'early', 1);
function early() {}
function late() {}`,
    });
    expect(handlers(db, 'action', 'init')).toEqual([
      { qname: 'early', priority: 1 },
      { qname: 'late', priority: 99 },
    ]);
  });

  test('the default priority is 10 when omitted', async () => {
    const { db } = await build({ 'p.php': `<?php add_action('init', 'go'); function go() {}` });
    expect(handlers(db, 'action', 'init')[0]?.priority).toBe(10);
  });

  test('actions and filters are separate entities even with the same name', async () => {
    const { db } = await build({
      'p.php': `<?php
function a() { do_action('shared'); }
function b() { apply_filters('shared', 1); }`,
    });
    expect(entity(db, 'action', 'shared')).toBeTruthy();
    expect(entity(db, 'filter', 'shared')).toBeTruthy();
    expect(entity(db, 'action', 'shared')!.id).not.toBe(entity(db, 'filter', 'shared')!.id);
  });
});

describe('callback shapes', () => {
  test('[$this, method] resolves against the enclosing class', async () => {
    // Prototype ignores the receiver entirely and matches the bare method name.
    const { db } = await build({
      'p.php': `<?php
class Plugin {
  public function boot() { add_action('init', [$this, 'handle']); }
  public function handle() {}
}`,
    });
    expect(handlers(db, 'action', 'init').map((h) => h.qname)).toEqual(['Plugin::handle']);
  });

  test("'Class::method' string callbacks resolve", async () => {
    const { db } = await build({
      'p.php': `<?php
class Plugin { public static function handle() {} }
add_action('init', 'Plugin::handle');`,
    });
    expect(handlers(db, 'action', 'init').map((h) => h.qname)).toEqual(['Plugin::handle']);
  });

  test('closure callbacks resolve to the closure symbol', async () => {
    // Prototype emits no edge at all for a closure callback.
    const { db } = await build({ 'p.php': `<?php add_action('init', function() { return 1; });` });
    const found = handlers(db, 'action', 'init');
    expect(found).toHaveLength(1);
    expect(found[0]!.qname).toContain('{closure#0}');
  });

  test("['ClassName', 'method'] resolves", async () => {
    const { db } = await build({
      'p.php': `<?php
class Handler { public static function go() {} }
add_action('init', ['Handler', 'go']);`,
    });
    expect(handlers(db, 'action', 'init').map((h) => h.qname)).toEqual(['Handler::go']);
  });
});

describe('honesty', () => {
  test('an interpolated hook name becomes a pattern, not a false literal', async () => {
    const { db } = await build({
      'p.php': `<?php function f($type) { do_action("save_post_{$type}"); }`,
    });
    // Recording this as the literal `save_post_` would invent a hook and
    // attach every handler to it.
    expect(entity(db, 'action', 'save_post_')).toBeFalsy();
    const pattern = entity(db, 'action', 'save_post_*');
    expect(pattern).toBeTruthy();
    expect(JSON.parse(pattern!.meta).pattern).toBe(true);
  });

  test('a fully dynamic hook name is reported, not guessed', async () => {
    const { pass } = await build({ 'p.php': `<?php function f($h) { do_action($h); }` });
    expect(pass.notes.some((n) => n.includes('not statically known'))).toBe(true);
  });

  test('an unresolvable callback still records the registration', async () => {
    const { db, pass } = await build({ 'p.php': `<?php add_action('init', 'nowhere_defined');` });
    // The listen edge exists even though the handler does not resolve, so the
    // hook is still visible in the graph.
    expect(entity(db, 'action', 'init')).toBeTruthy();
    expect(pass.notes.some((n) => n.includes('callback not resolvable'))).toBe(true);
  });

  test('remove_action is distinguished from add_action', async () => {
    const { db } = await build({
      'p.php': `<?php
add_action('init', 'go');
remove_action('init', 'go');
function go() {}`,
    });
    const types = db.db
      .query<{ type: string }, []>(`SELECT DISTINCT type FROM edges WHERE type LIKE 'wp:%' ORDER BY type`)
      .all()
      .map((r) => r.type);
    expect(types).toContain('wp:listens');
    expect(types).toContain('wp:removes');
  });
});

describe('entities', () => {
  test('post types, taxonomies and shortcodes become entities', async () => {
    const { db } = await build({
      'p.php': `<?php
function setup() {
  register_post_type('book', []);
  register_taxonomy('genre', 'book', []);
  add_shortcode('mybox', 'render_box');
}`,
    });
    expect(entity(db, 'post_type', 'book')).toBeTruthy();
    expect(entity(db, 'taxonomy', 'genre')).toBeTruthy();
    expect(entity(db, 'shortcode', 'mybox')).toBeTruthy();
  });

  test('a registration links back to the code that registers it', async () => {
    const { db } = await build({
      'p.php': `<?php function setup() { register_post_type('book', []); }`,
    });
    const row = db.db
      .query<{ qname: string }, []>(
        `SELECT s.qname FROM entities en
           JOIN edges e ON e.dst = en.id AND e.type = 'wp:registers'
           JOIN symbols s ON s.id = e.src
          WHERE en.kind = 'post_type' AND en.name = 'book'`,
      )
      .get();
    expect(row?.qname).toBe('setup');
  });
});

test('pattern segments link both fire directions and fully variable hooks retain candidates', async () => {
  const { db } = await build({'p.php': `<?php
function concrete_fire() { do_action('save_post_book_done'); }
function pattern_fire($type) { do_action("publish_{$type}_done"); }
function dynamic_fire($hook) { do_action($hook); }
function handler() {}
add_action("save_post_{$type}_done", 'handler');
add_action('publish_book_done', 'handler');
add_action('save_post_book_wrong', 'handler');
`});
  try {
    expect(entity(db, 'action', 'save_post_*_done')).toBeTruthy();
    const matches = db.db.prepare("SELECT a.name src,b.name dst,e.confidence FROM edges e JOIN entities a ON a.id=e.src JOIN entities b ON b.id=e.dst WHERE e.type='wp:matches' ORDER BY a.name").all() as {src:string;dst:string;confidence:number}[];
    expect(matches.length).toBe(2);
    expect(matches.every((edge) => edge.confidence >= 0.5 && edge.confidence < 1)).toBe(true);
    expect(matches.some((edge) => edge.dst.includes('wrong'))).toBe(false);
    for (const name of ['concrete_fire','pattern_fire']) expect(shortestPath(db,lookup(db,name)!,lookup(db,'handler')!)!.at(-1)!.confidence).toBeGreaterThanOrEqual(0.5);
    const dynamic = db.db.prepare("SELECT meta FROM refs WHERE name='do_action' AND json_extract(meta,'$.dynamic_hook.unresolved')=1").get() as {meta:string};
    expect(JSON.parse(dynamic.meta).dynamic_hook.candidates.length).toBe(3);
  } finally { db.close(); }
});

test('authenticated and public AJAX callbacks are distinct entry kinds', async () => {
  const { db } = await build({'p.php': `<?php function authenticated() {} function public_handler() {} add_action('wp_ajax_save', 'authenticated'); add_action('wp_ajax_nopriv_save', 'public_handler');`});
  try {
    const entries = db.db.prepare("SELECT s.name,e.kind FROM entry_points e JOIN symbols s ON s.id=e.symbol_id ORDER BY s.name").all();
    expect(entries).toEqual([{name:'authenticated',kind:'wordpress:ajax'},{name:'public_handler',kind:'wordpress:ajax_public'}]);
  } finally { db.close(); }
});

test('external callbacks retain names and registration coordinates without invented definitions', async () => {
  const {db} = await build({'footer.php': `<?php
add_filter('nav_menu_item_id', '__return_empty_string', 20);
remove_filter('nav_menu_item_id', '__return_empty_string', 20);
add_filter('nav_menu_item_id', 'client_missing_handler', 30);
`});
  const hook = resolveHook(db,'nav_menu_item_id')[0]!;
  expect(hook.handlers.length).toBe(2);
  expect(hook.handlers[0]!.qname).toBe('__return_empty_string');
  expect(hook.handlers[0]!.resolution).toBe('external');
  expect(hook.handlers[0]!.path).toBe(null);
  expect(hook.handlers[0]!.id).toBe(null);
  expect(hook.handlers[0]!.registration!.line).toBe(2);
  expect(hook.handlers[0]!.scopePair!.kind).toBe('lexical_add_remove');
  expect(hook.handlers[0]!.scopePair!.removal_site.line).toBe(3);
  expect(hook.handlers[1]!.resolution).toBe('unresolved');
  expect(hook.removals.length).toBe(1);
  expect(hook.removals[0]!.callback_name).toBe('__return_empty_string');
});
test('removal-only callbacks create neither a dispatch nor AJAX entry', async () => {
  const {db} = await build({'plugin.php': `<?php
function removed_callback() {}
remove_action('wp_ajax_removed', 'removed_callback');
`});
  const hook = resolveHook(db,'wp_ajax_removed')[0]!;
  expect(hook.handlers.length).toBe(0);
  expect(hook.removals.length).toBe(1);
  expect((db.db.prepare('SELECT count(*) c FROM entry_points').get() as {c:number}).c).toBe(0);
});

test('repeated callback priorities and both nested hook caps remain explicit', async () => {
  const {db}=await build({'plugin.php': `<?php
function callback() {}
add_action('multiple','callback',10);
add_action('multiple','callback',20);
function fire_one() { do_action('multiple'); }
function fire_two() { do_action('multiple'); }
`});
  const full=resolveHook(db,'multiple')[0]!;
  expect(full.handlers.map(item=>item.priority)).toEqual([10,20]);
  const bounded=resolveHook(db,'multiple',1)[0]!;
  expect(bounded.handlersTotal).toBe(2);
  expect(bounded.firedByTotal).toBe(2);
  expect(bounded.handlers.length).toBe(1);
  expect(bounded.firedBy.length).toBe(1);
  expect(bounded.truncated).toBe(true);
});
