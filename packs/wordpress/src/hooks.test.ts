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
import { runWordPressFacts } from './facts.ts';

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
    // The capability the project exists for.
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
    // outside any declaration.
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
    // The receiver matters: matching the bare method name is not enough.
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
    // A closure callback still gets an edge.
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
  const { db } = await build({
    'p.php': `<?php
function concrete_fire() { do_action('save_post_book_done'); }
function pattern_fire($type) { do_action("publish_{$type}_done"); }
function dynamic_fire($hook) { do_action($hook); }
function handler() {}
add_action("save_post_{$type}_done", 'handler');
add_action('publish_book_done', 'handler');
add_action('save_post_book_wrong', 'handler');
`,
  });
  try {
    expect(entity(db, 'action', 'save_post_*_done')).toBeTruthy();
    const matches = db.db
      .prepare(
        "SELECT a.name src,b.name dst,e.confidence FROM edges e JOIN entities a ON a.id=e.src JOIN entities b ON b.id=e.dst WHERE e.type='wp:matches' ORDER BY a.name",
      )
      .all() as { src: string; dst: string; confidence: number }[];
    expect(matches.length).toBe(2);
    expect(matches.every((edge) => edge.confidence >= 0.5 && edge.confidence < 1)).toBe(true);
    expect(matches.some((edge) => edge.dst.includes('wrong'))).toBe(false);
    for (const name of ['concrete_fire', 'pattern_fire'])
      expect(
        shortestPath(db, lookup(db, name)!, lookup(db, 'handler')!)!.at(-1)!.confidence,
      ).toBeGreaterThanOrEqual(0.5);
    const dynamic = db.db
      .prepare(
        "SELECT meta FROM refs WHERE name='do_action' AND json_extract(meta,'$.dynamic_hook.unresolved')=1",
      )
      .get() as { meta: string };
    expect(JSON.parse(dynamic.meta).dynamic_hook.candidates.length).toBe(3);
  } finally {
    db.close();
  }
});

test('authenticated and public AJAX callbacks are distinct entry kinds', async () => {
  const { db } = await build({
    'p.php': `<?php function authenticated() {} function public_handler() {} add_action('wp_ajax_save', 'authenticated'); add_action('wp_ajax_nopriv_save', 'public_handler');`,
  });
  try {
    const entries = db.db
      .prepare('SELECT s.name,e.kind FROM entry_points e JOIN symbols s ON s.id=e.symbol_id ORDER BY s.name')
      .all();
    expect(entries).toEqual([
      { name: 'authenticated', kind: 'wordpress:ajax' },
      { name: 'public_handler', kind: 'wordpress:ajax_public' },
    ]);
  } finally {
    db.close();
  }
});

test('external callbacks retain names and registration coordinates without invented definitions', async () => {
  const { db } = await build({
    'footer.php': `<?php
add_filter('nav_menu_item_id', '__return_empty_string', 20);
remove_filter('nav_menu_item_id', '__return_empty_string', 20);
add_filter('nav_menu_item_id', 'client_missing_handler', 30);
`,
  });
  const hook = resolveHook(db, 'nav_menu_item_id')[0]!;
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
  const { db } = await build({
    'plugin.php': `<?php
function removed_callback() {}
remove_action('wp_ajax_removed', 'removed_callback');
`,
  });
  const hook = resolveHook(db, 'wp_ajax_removed')[0]!;
  expect(hook.handlers.length).toBe(0);
  expect(hook.removals.length).toBe(1);
  expect((db.db.prepare('SELECT count(*) c FROM entry_points').get() as { c: number }).c).toBe(0);
});

test('repeated callback priorities and both nested hook caps remain explicit', async () => {
  const { db } = await build({
    'plugin.php': `<?php
function callback() {}
add_action('multiple','callback',10);
add_action('multiple','callback',20);
function fire_one() { do_action('multiple'); }
function fire_two() { do_action('multiple'); }
`,
  });
  const full = resolveHook(db, 'multiple')[0]!;
  expect(full.handlers.map((item) => item.priority)).toEqual([10, 20]);
  const bounded = resolveHook(db, 'multiple', 1)[0]!;
  expect(bounded.handlersTotal).toBe(2);
  expect(bounded.firedByTotal).toBe(2);
  expect(bounded.handlers.length).toBe(1);
  expect(bounded.firedBy.length).toBe(1);
  expect(bounded.truncated).toBe(true);
});

describe('constant hook names', () => {
  const notStatic = (notes: string[]) => notes.filter((n) => n.includes('not statically known'));
  const edgeConfidence = (db: GraphDb, kind: string, name: string, type: string) =>
    (
      db.db
        .prepare(
          `SELECT e.confidence c FROM entities en JOIN edges e ON (e.src = en.id OR e.dst = en.id) AND e.type = ? WHERE en.kind = ? AND en.name = ?`,
        )
        .get(type, kind, name) as { c: number } | undefined
    )?.c;

  test('a hook named by a class constant is linked (audit repro)', async () => {
    const { db, pass } = await build({
      'ExampleCronJob.php': `<?php
namespace ProjectName\\Features\\Modules\\Cron;
class ExampleCronJob {
  public const HOOK = 'project_name_features_daily_cleanup';
  public const RECURRENCE = 'daily';
  public function register() { add_action( self::HOOK, [ $this, 'run' ] ); }
  public function maybe_schedule() { wp_schedule_event( time(), self::RECURRENCE, self::HOOK ); }
  public function run() {}
}`,
    });
    try {
      expect(handlers(db, 'action', 'project_name_features_daily_cleanup').map((h) => h.qname)).toContain(
        'ProjectName\\Features\\Modules\\Cron\\ExampleCronJob::run',
      );
      expect(entity(db, 'cron_event', 'project_name_features_daily_cleanup')).toBeTruthy();
      expect(notStatic(pass.notes)).toEqual([]);
      expect(edgeConfidence(db, 'action', 'project_name_features_daily_cleanup', 'wp:listens')).toBe(1);
      expect(resolveHook(db, 'project_name_features_daily_cleanup')[0]!.handlers.length).toBe(1);

      runWordPressFacts(db, db.info.root);
      // The engine registers the pack's control edge kinds; this test runs the passes directly.
      db.db.run("INSERT OR REPLACE INTO control_kinds VALUES('wordpress:schedules', 8)");
      const scheduler = lookup(db, 'ProjectName\\Features\\Modules\\Cron\\ExampleCronJob::maybe_schedule')!;
      const scheduled = db.db
        .prepare(
          `SELECT en.name FROM edges e JOIN entities en ON en.id = e.dst WHERE e.src = ? AND e.type = 'wordpress:schedules'`,
        )
        .all(scheduler) as { name: string }[];
      expect(scheduled.map((r) => r.name)).toEqual(['project_name_features_daily_cleanup']);
      expect(
        shortestPath(db, scheduler, lookup(db, 'ProjectName\\Features\\Modules\\Cron\\ExampleCronJob::run')!),
      ).toBeTruthy();
    } finally {
      db.close();
    }
  });

  test('constants declared in another file or after use fold too', async () => {
    const { db } = await build({
      'plugin.php': `<?php define('MY_HOOK', 'boot_done');`,
      'other.php': `<?php function go() { do_action(MY_HOOK); }`,
      'consts.php': `<?php namespace Lib; class Consts { const SAVED = 'saved'; }`,
      'user.php': `<?php
use Lib\\Consts;
function h() {}
add_action(Consts::SAVED, 'h');
class Later { public function r() { add_filter(self::LATE, [$this, 'f']); } public function f() {} const LATE = 'late_filter'; }`,
    });
    try {
      expect(firedBy(db, 'boot_done')).toContain('go');
      expect(handlers(db, 'action', 'saved').map((h) => h.qname)).toContain('h');
      expect(handlers(db, 'filter', 'late_filter').map((h) => h.qname)).toContain('Later::f');
    } finally {
      db.close();
    }
  });

  test('inherited and parent constants fold through the class hierarchy', async () => {
    const { db } = await build({
      'p.php': `<?php
class Base { const HOOK = 'inh'; }
class Child extends Base {
  function r() { add_action(self::HOOK, [$this, 'run']); add_action(parent::HOOK, [$this, 'other']); }
  function run() {}
  function other() {}
}`,
    });
    try {
      expect(handlers(db, 'action', 'inh').map((h) => h.qname)).toEqual(['Child::other', 'Child::run']);
    } finally {
      db.close();
    }
  });

  test('non-foldable constants stay unresolved and are not guessed', async () => {
    const { db, pass } = await build({
      'p.php': `<?php
define('X', 'a');
define('X', 'b');
class K {
  const BASE = 'base';
  const P = self::BASE . '_x';
  const N = 3;
  function f() { do_action(self::P); do_action(self::N); do_action(X); do_action(UNDEFINED_C); }
}`,
    });
    try {
      expect(notStatic(pass.notes).length).toBe(4);
      expect(pass.notes.some((n) => n.includes('self::P'))).toBe(true);
      expect(pass.notes.some((n) => /X.*conflicting/.test(n))).toBe(true);
      const unresolved = (
        db.db
          .prepare("SELECT count(*) c FROM refs WHERE json_extract(meta,'$.dynamic_hook.unresolved')=1")
          .get() as { c: number }
      ).c;
      expect(unresolved).toBe(4);
      for (const name of ['a', 'b', '_x', 'base_x', '3']) expect(entity(db, 'action', name)).toBeFalsy();
    } finally {
      db.close();
    }
  });

  test('a namespaced constant with an unreadable value blocks the global fallback', async () => {
    const { db, pass } = await build({
      'p.php': `<?php
namespace { const HOOK = 'global'; }
namespace App { const HOOK = 'local' . '_hook'; function f() { do_action(HOOK); } }`,
    });
    try {
      expect(entity(db, 'action', 'global')).toBeFalsy();
      expect(notStatic(pass.notes).length).toBe(1);
    } finally {
      db.close();
    }
  });

  test('a define() with an unreadable value competes with a literal one', async () => {
    const { db, pass } = await build({
      'p.php': `<?php
if (PHP_VERSION_ID > 80000) { define('HOOK', 'real' . '_hook'); } else { define('HOOK', 'fake'); }
function f() { do_action(HOOK); }`,
    });
    try {
      expect(entity(db, 'action', 'fake')).toBeFalsy();
      expect(notStatic(pass.notes).length).toBe(1);
    } finally {
      db.close();
    }
  });

  test('only the builtin define() defines a constant', async () => {
    const { db } = await build({
      'method.php': `<?php
class Store { function define($a, $b) {} }
$s = new Store;
$s->define('HOOK', 'fake');
Store::define('HOOK2', 'fake2');
function f() { do_action(HOOK); do_action(HOOK2); }`,
      'ns.php': `<?php
namespace Mine;
function define($a, $b) {}
define('HOOK3', 'fake3');
function g() { do_action(HOOK3); }`,
    });
    try {
      for (const name of ['fake', 'fake2', 'fake3']) expect(entity(db, 'action', name)).toBeFalsy();
    } finally {
      db.close();
    }
  });

  test('use const and namespace aliases reach the imported constant', async () => {
    const { db } = await build({
      'p.php': `<?php
namespace Lib { const HOOK = 'aliased'; }
namespace App {
  use const Lib\\HOOK as H;
  use Lib as L;
  function f() { do_action(H); }
  function g() { do_action(L\\HOOK); }
}`,
    });
    try {
      expect(firedBy(db, 'aliased')).toEqual(['App\\f', 'App\\g']);
    } finally {
      db.close();
    }
  });

  test('parent:: looks in the parent class, not in a used trait', async () => {
    const { db, pass } = await build({
      'p.php': `<?php
trait T { const HOOK = 'trait'; }
class Base { const HOOK = 'base'; }
class Child extends Base { use T; function f() { do_action(parent::HOOK); } }`,
    });
    try {
      expect(firedBy(db, 'base')).toEqual(['Child::f']);
      expect(entity(db, 'action', 'trait')).toBeFalsy();
      expect(notStatic(pass.notes)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('a constant from a used trait, nested or direct, wins over an inherited one', async () => {
    const { db, pass } = await build({
      'nested.php': `<?php
trait Inner { const HOOK = 'actual'; }
trait Outer { use Inner; }
class Base { const HOOK = 'wrong'; }
class Child extends Base { use Outer; function reg() { add_action(self::HOOK, [$this, 'h']); } function h() {} }`,
      'direct.php': `<?php
trait Direct { const HOOK2 = 'direct_actual'; }
class Base2 { const HOOK2 = 'direct_wrong'; }
class Child2 extends Base2 { use Direct; function reg() { add_action(self::HOOK2, [$this, 'h']); } function h() {} }`,
      'parent.php': `<?php
trait PT { const HOOK3 = 'from_parent_trait'; }
class P3 { use PT; }
class C3 extends P3 { function reg() { add_action(self::HOOK3, [$this, 'h']); } function h() {} }`,
    });
    try {
      expect(handlers(db, 'action', 'actual').map((h) => h.qname)).toEqual(['Child::h']);
      expect(entity(db, 'action', 'wrong')).toBeFalsy();
      expect(handlers(db, 'action', 'direct_actual').map((h) => h.qname)).toEqual(['Child2::h']);
      expect(entity(db, 'action', 'direct_wrong')).toBeFalsy();
      expect(handlers(db, 'action', 'from_parent_trait').map((h) => h.qname)).toEqual(['C3::h']);
      expect(pass.notes.filter((n) => n.includes('conflicting'))).toEqual([]);
      expect(notStatic(pass.notes)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('an explicitly global \\define() counts even when a namespaced define() exists', async () => {
    const { db } = await build({
      'p.php': `<?php
namespace Other { function define($name, $value) {} }
namespace { \\define('HOOK', 'actual'); function reg() { add_action(HOOK, 'h'); } function h() {} }`,
    });
    try {
      expect(handlers(db, 'action', 'actual').map((h) => h.qname)).toEqual(['h']);
    } finally {
      db.close();
    }
  });

  test('class names in a constant reference match case-insensitively; constant names do not', async () => {
    const { db } = await build({
      'p.php': `<?php
class Hooks { const HOOK = 'case_hook'; const Lower = 'nope'; }
function f() { do_action(hooks::HOOK); do_action(Hooks::LOWER); }`,
    });
    try {
      expect(firedBy(db, 'case_hook')).toEqual(['f']);
      expect(entity(db, 'action', 'nope')).toBeFalsy();
    } finally {
      db.close();
    }
  });

  test('a grouped use import reaches the imported class, not a same-named local one', async () => {
    const { db } = await build({
      'lib.php': `<?php namespace Lib; class K { const HOOK = 'actual'; }`,
      'app.php': `<?php namespace App; class K { const HOOK = 'wrong'; }`,
      'use.php': `<?php
namespace App { use Lib\\{K}; function reg() { do_action(K::HOOK); } }
namespace App2 { use Lib\\{K as Alias}; function reg() { do_action(Alias::HOOK); } }`,
    });
    try {
      expect(firedBy(db, 'actual')).toEqual(['App2\\reg', 'App\\reg']);
      expect(entity(db, 'action', 'wrong')).toBeFalsy();
    } finally {
      db.close();
    }
  });

  test('self:: and parent:: in a trait method resolve in the consuming class', async () => {
    const { db, pass } = await build({
      'p.php': `<?php
trait Registers { function reg() { add_action(self::HOOK, 'h'); } }
class C { use Registers; const HOOK = 'actual'; }
function h() {}
class Base { const UP = 'parent_actual'; }
trait Up { function reg2() { add_action(parent::UP, 'h'); } }
class D extends Base { use Up; const UP = 'own'; }`,
    });
    try {
      expect(handlers(db, 'action', 'actual').map((h) => h.qname)).toEqual(['h']);
      expect(handlers(db, 'action', 'parent_actual').map((h) => h.qname)).toEqual(['h']);
      expect(entity(db, 'action', 'own')).toBeFalsy();
      expect(notStatic(pass.notes)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('a trait constant reference abstains when its consuming classes disagree', async () => {
    const { db, pass } = await build({
      'p.php': `<?php
trait Registers { function reg() { add_action(self::HOOK, 'h'); } }
class A { use Registers; const HOOK = 'a'; }
class B { use Registers; const HOOK = 'b'; }
trait Same { function reg() { do_action(self::SAME); } }
class E { use Same; const SAME = 'same'; }
class F { use Same; const SAME = 'same'; }
function h() {}`,
    });
    try {
      expect(entity(db, 'action', 'a')).toBeFalsy();
      expect(entity(db, 'action', 'b')).toBeFalsy();
      expect(entity(db, 'action', 'same')).toBeTruthy();
      expect(notStatic(pass.notes).length).toBe(1);
    } finally {
      db.close();
    }
  });

  test('a mixed-case PARENT:: looks in the parent class', async () => {
    const { db } = await build({
      'p.php': `<?php
class P { const HOOK = 'actual'; }
class C extends P { const HOOK = 'wrong'; function reg() { do_action(PARENT::HOOK); do_action(Self::HOOK); } }`,
    });
    try {
      expect(firedBy(db, 'actual')).toEqual(['C::reg']);
      expect(firedBy(db, 'wrong')).toEqual(['C::reg']);
    } finally {
      db.close();
    }
  });

  test('a static:: hook name carries less confidence than self::', async () => {
    const { db } = await build({
      'p.php': `<?php
class S {
  const A = 'self_hook';
  const B = 'static_hook';
  function f() { do_action(self::A); do_action(static::B); }
}`,
    });
    try {
      expect(edgeConfidence(db, 'action', 'self_hook', 'wp:fires')).toBe(1);
      expect(edgeConfidence(db, 'action', 'static_hook', 'wp:fires')).toBe(0.9);
    } finally {
      db.close();
    }
  });

  test('a static:: entity name carries less confidence than self::', async () => {
    const { db } = await build({
      'p.php': `<?php
class S {
  const A = 'self_type';
  const B = 'static_type';
  function f() { register_post_type(self::A, []); register_post_type(static::B, []); }
}`,
    });
    try {
      expect(edgeConfidence(db, 'post_type', 'self_type', 'wp:registers')).toBe(1);
      expect(edgeConfidence(db, 'post_type', 'static_type', 'wp:registers')).toBe(0.9);
    } finally {
      db.close();
    }
  });

  test('a ref that folds on a later pass drops its stale dynamic marker', async () => {
    const { db } = await build({
      'p.php': `<?php class T { const H = 'later'; function f() { do_action(self::H); } }`,
    });
    try {
      const ref = db.db.prepare("SELECT id, meta FROM refs WHERE name='do_action'").get() as {
        id: number;
        meta: string;
      };
      db.db.run('UPDATE refs SET meta=? WHERE id=?', [
        JSON.stringify({ ...JSON.parse(ref.meta), dynamic_hook: { unresolved: true, candidates: [] } }),
        ref.id,
      ]);
      runHookPass(db);
      const after = JSON.parse(
        (db.db.prepare('SELECT meta FROM refs WHERE id=?').get(ref.id) as { meta: string }).meta,
      );
      expect(after.dynamic_hook).toBe(undefined);
    } finally {
      db.close();
    }
  });
});
