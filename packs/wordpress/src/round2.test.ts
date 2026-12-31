import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';
import { findEntity, lookup, overridesOf, resolveHook, shortestPath, subclassesOf } from '@saguri/query';

import { runHookPass } from './hooks.ts';
import { runWordPressFacts } from './facts.ts';
import { runClosurePass, runLoaderPass, runVirtualPass } from '../../php/src/loaders.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-wp-round2-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const db = GraphDb.open({ path: ':memory:', root });
  const registry = buildRegistry();
  for (const kind of registry.edgeKinds()) {
    if (kind.control) db.db.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', [kind.id, kind.weight]);
    if (kind.role) db.db.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', [kind.id, kind.role]);
  }
  await index({ root, db, registry });
  resolve({ db });
  runHookPass(db);
  runWordPressFacts(db, root);
  runLoaderPass(db);
  runVirtualPass(db);
  runClosurePass(db);
  return db;
}

const handlers = (db: GraphDb, name: string) =>
  resolveHook(db, name).flatMap((h) => h.handlers.map((x) => x.qname));

describe('round two: loaders, families, dynamic names, CLI classes', () => {
  test('a hook loader object registers [ component, method ] for each class the component holds', async () => {
    const db = await build({
      'plugin.php': `<?php
class Loader { public function add_action( $hook, $component, $callback, $priority = 10 ) {} }
abstract class Purger { public function purge_all() {} public function trash() {} }
class Fast_Purger extends Purger { public function purge_all() {} }
class Redis_Purger extends Purger { public function purge_all() {} }
class Admin { public function feeds() {} }
class Plugin {
	private $loader;
	/** @param Admin $admin */
	private function more( $admin ) { $this->loader->add_action( 'wp_ajax_more', $admin, 'feeds' ); }
	public function define() {
		$admin = new Admin();
		if ( FAST ) { $purger = new Fast_Purger(); } else { $purger = new Redis_Purger(); }
		$this->loader->add_action( 'wp_ajax_feeds', $admin, 'feeds' );
		$this->loader->add_action( 'purge_everything', $purger, 'purge_all', 5 );
		$this->loader->add_action( 'trash_it', $purger, 'trash' );
	}
}
`,
    });
    expect(handlers(db, 'wp_ajax_feeds')).toEqual(['Admin::feeds']);
    expect(handlers(db, 'wp_ajax_more')).toEqual(['Admin::feeds']);
    expect(handlers(db, 'purge_everything').sort()).toEqual([
      'Fast_Purger::purge_all',
      'Redis_Purger::purge_all',
    ]);
    expect(handlers(db, 'trash_it')).toEqual(['Purger::trash']);
  });

  test('__CLASS__ and concatenated names: a concrete hook also answers with the pattern that covers it', async () => {
    const db = await build({
      'p.php': `<?php
class Email { public function __construct() { add_action( 'user_options_' . __CLASS__, array( $this, 'options' ) ); } public function options() {} }
class Core { public function render( $key ) { do_action( 'user_options_' . $key ); } }
`,
    });
    const hooks = resolveHook(db, 'user_options_Email');
    expect(hooks.map((h) => h.name)).toEqual(['user_options_Email', 'user_options_*']);
    expect(hooks[0]!.handlers.map((h) => [h.qname, (h.registration as { by?: string }).by])).toEqual([
      ['Email::options', 'Email::__construct'],
    ]);
    expect(hooks[1]!.firedBy.map((f) => f.qname)).toEqual(['Core::render']);
  });

  test('overrides, virtual dispatch on an untyped receiver, closures and string class names', async () => {
    const db = await build({
      'p.php': `<?php
abstract class Provider { abstract public function begin( $user ); }
class Email extends Provider { public function begin( $user ) { $this->send(); } public function send() {} }
class Totp extends Provider { public function begin( $user ) {} }
class Core {
	public function process( $provider ) { $provider->begin( 1 ); }
	public function walk( array $items ) { array_walk( $items, function ( $item ) { $this->each( $item ); } ); }
	public function each( $item ) {}
	public function boot() { $cls = '\\\\App\\\\Page'; $page = new $cls(); $page->hooks(); }
}
`,
      'page.php': `<?php
namespace App;
class Page { public function hooks() {} }
`,
    });
    expect(overridesOf(db, lookup(db, 'Provider::begin')!).map((o) => o.qname)).toEqual([
      'Email::begin',
      'Totp::begin',
    ]);
    expect(
      shortestPath(db, lookup(db, 'Core::process')!, lookup(db, 'Email::send')!, 8, 0.3)?.map((s) => s.qname),
    ).toEqual(['Core::process', 'Email::begin', 'Email::send']);
    expect(shortestPath(db, lookup(db, 'Core::walk')!, lookup(db, 'Core::each')!, 8, 0.3)?.length).toBe(3);
    const boot = db.db
      .prepare(
        `SELECT d.qname FROM edges e JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst WHERE s.qname = 'Core::boot' AND e.type IN ('calls','constructs') ORDER BY 1`,
      )
      .all() as { qname: string }[];
    expect(boot.map((r) => r.qname)).toEqual(['App\\Page', 'App\\Page::hooks']);
  });

  test('a WP-CLI command class makes each public method a subcommand, named by @subcommand', async () => {
    const db = await build({
      'cli.php': `<?php
class Tool_Command {
	/** @subcommand list-things */
	public function list_things() {}
	public function purge_all() {}
	private function helper() {}
	protected function print_success() {}
	public static function factory() {}
}
WP_CLI::add_command( 'tool', 'Tool_Command' );
`,
    });
    const commands = findEntity(db, { kind: 'cli_command' }).items.map((c) => [
      c.name,
      c.handlers?.map((h) => h.qname),
    ]);
    expect(commands).toEqual([
      ['tool', ['Tool_Command']],
      ['tool list-things', ['Tool_Command::list_things']],
      ['tool purge-all', ['Tool_Command::purge_all']],
    ]);
  });
});

test('include expressions never dispatch to similarly named methods', async () => {
  const db = await build({
    'p.php': `<?php
class Collection { public function require() {} }
class ChildCollection extends Collection { public function require() {} }
class Main { public function boot() { require_once BASE_PATH . 'cli.php'; } }
`,
  });
  const rows = db.db.prepare("SELECT * FROM edges WHERE type = 'php:virtual'").all();
  expect(rows.length).toBe(0);
});

test('a call on a declared type also reaches the classes that override the method', async () => {
  const db = await build({
    'p.php': `<?php
class Skin { public function after() {} }
class Theme_Skin extends Skin { public function after() {} }
class Other { public function after() {} }
class Upgrader {
	private Skin $skin;
	public function upgrade() { $this->skin->after(); }
	public function given( Skin $skin ) { $skin->after(); }
	public function made() { $skin = new Skin(); $skin->after(); }
}
`,
  });
  const callers = db.db.prepare(
    'SELECT a.name FROM edges e JOIN symbols a ON a.id = e.src JOIN symbols b ON b.id = e.dst WHERE b.qname = ? ORDER BY a.name',
  );
  expect(callers.all('Theme_Skin::after')).toEqual([{ name: 'given' }, { name: 'upgrade' }]);
  expect(callers.all('Other::after')).toEqual([]);
  expect(callers.all('Skin::after')).toEqual([{ name: 'given' }, { name: 'made' }, { name: 'upgrade' }]);
});

test('Action Scheduler and WP-Cron scheduling show as what fires a hook', async () => {
  const db = await build({
    'p.php': `<?php
class Sync {
	public function queue() { as_schedule_single_action( time() + 10, 'acme_sync', array(), 'acme' ); }
	public function nightly() { wp_schedule_event( time(), 'daily', 'acme_sync' ); }
	public function soon() { as_enqueue_async_action( 'acme_sync' ); }
}
`,
  });
  const action = resolveHook(db, 'acme_sync').find((hook) => hook.kind === 'action')!;
  expect(action.firedBy.map((f) => f.qname).sort()).toEqual(['Sync::nightly', 'Sync::queue', 'Sync::soon']);
});

test('a Customizer setting is a theme_mod entity: who registers it, who reads it, its sanitize callback', async () => {
  const db = await build({
    'customize.php': `<?php
class Theme_Customize {
	public static function register( $wp_customize ) {
		$wp_customize->add_setting( 'retina_logo', array( 'type' => 'theme_mod', 'sanitize_callback' => array( __CLASS__, 'sanitize_checkbox' ) ) );
		$wp_customize->add_setting( 'site_flag', array( 'type' => 'option' ) );
	}
	public static function sanitize_checkbox( $checked ) { return (bool) $checked; }
}
`,
    'functions.php': `<?php
function theme_logo() { return get_theme_mod( 'retina_logo', false ); }
function theme_reset() { remove_theme_mod( 'retina_logo' ); }
`,
  });
  const [mod] = findEntity(db, { kind: 'theme_mod', name: 'retina_logo' }).items;
  expect(mod!.handlers?.map((h) => h.qname)).toEqual(['Theme_Customize::sanitize_checkbox']);
  expect(mod!.usedBy?.map((u) => `${u.edge} ${u.qname}`).sort()).toEqual([
    'wordpress:reads theme_logo',
    'wordpress:registers Theme_Customize::register',
    'wordpress:writes theme_reset',
  ]);
  expect(findEntity(db, { kind: 'option', name: 'site_flag' }).items.length).toBe(1);
});

test('subclasses of a class the index does not hold, each with the methods it declares', async () => {
  const db = await build({
    'walker.php': `<?php
class Theme_Walker_Page extends Walker_Page { public function start_el( &$output, $page, $depth = 0, $args = array(), $id = 0 ) {} }
class Theme_Walker_Child extends Theme_Walker_Page { public function start_el( &$output, $page, $depth = 0, $args = array(), $id = 0 ) {} public function extra() {} }
class Unrelated extends WP_Widget {}
`,
  });
  const subs = subclassesOf(db, { name: 'Walker_Page' }).map((c) => [
    c.qname,
    c.extends,
    c.methods.map((m) => m.qname),
  ]);
  expect(subs).toEqual([
    ['Theme_Walker_Page', 'Walker_Page', ['Theme_Walker_Page::start_el']],
    ['Theme_Walker_Child', 'Theme_Walker_Page', ['Theme_Walker_Child::start_el']],
  ]);
});
