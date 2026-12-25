import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';
import { findEntity, lookup, namedEntityWiring, shortestPath } from '@saguri/query';

import { runHookPass } from './hooks.ts';
import { runWordPressFacts } from './facts.ts';
import { runLoaderPass } from '../../php/src/loaders.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-wp-wiring-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const db = GraphDb.open({ path: ':memory:', root });
  const registry = buildRegistry();
  // As the engine does: path and trace follow the edge kinds packs mark as control.
  for (const kind of registry.edgeKinds()) {
    if (kind.control) db.db.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', [kind.id, kind.weight]);
    if (kind.role) db.db.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', [kind.id, kind.role]);
  }
  await index({ root, db, registry });
  resolve({ db });
  runWordPressFacts(db, root);
  runHookPass(db);
  runLoaderPass(db);
  return db;
}

const LOADER = `<?php
interface Registrable { public function register_hooks(): void; }
trait Loader {
	protected function load( array $classes ): void {
		foreach ( $classes as $class_name ) { $instance = new $class_name(); if ( $instance instanceof Registrable ) { $instance->register_hooks(); } }
	}
}
abstract class Module implements Registrable {
	use Loader;
	abstract protected function get_classes(): array;
	public function register_hooks(): void { $this->load( $this->get_classes() ); }
}
abstract class Controller implements Registrable {
	public function register_hooks(): void { add_action( 'rest_api_init', [ $this, 'register_routes' ] ); }
	public function register_routes(): void {}
}
final class Items extends Controller { public function register_routes(): void {} }
final class Rest extends Module { protected function get_classes(): array { return [ Items::class ]; } }
final class Main {
	use Loader;
	public const CLASSES = [ Rest::class ];
	public function __construct() { $this->load( self::CLASSES ); }
}
`;

describe('wiring a plugin through loaders, base classes and markup', () => {
  test('a class list handed to a loader reaches each listed class, and path follows it to a hook handler', async () => {
    const db = await build({ 'plugin.php': LOADER });
    const loads = (db.db.prepare(`SELECT s.qname src, d.qname dst FROM edges e JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst WHERE e.type = 'php:loads' ORDER BY 1, 2`).all() as { src: string; dst: string }[]).map((r) => `${r.src} -> ${r.dst}`);
    expect(loads).toEqual(['Main::__construct -> Module::register_hooks', 'Module::register_hooks -> Controller::register_hooks']);
    expect(shortestPath(db, lookup(db, 'Main::__construct')!, lookup(db, 'Items::register_routes')!, 8)).toBe(null);
    const path = shortestPath(db, lookup(db, 'Main::__construct')!, lookup(db, 'Items::register_routes')!, 8, 0.3)!;
    expect(path.map((step) => step.qname)).toEqual(['Main::__construct', 'Module::register_hooks', 'Controller::register_hooks', 'rest_api_init', 'Items::register_routes']);
  });

  test('settings fields named by the keys a method returns, and a block rendered through $this', async () => {
    const db = await build({ 'settings.php': `<?php
abstract class Block {
	abstract public static function get_name(): string;
	public function register_block(): void { $args = []; $args['render_callback'] = [ $this, 'render' ]; register_block_type( static::get_name(), $args ); }
	abstract public function render(): string;
}
final class Hero extends Block { public static function get_name(): string { return 'acme/hero'; } public function render(): string { return ''; } }
final class Options {
	private const PREFIX = 'acme_';
	public static function get_slug(): string { return 'acme-settings'; }
	protected function get_fields(): array { return [ self::PREFIX . 'title' => [], 'acme_count' => [] ]; }
	public function register_settings(): void {
		foreach ( $this->get_fields() as $name => $field ) { add_settings_field( $name, 'Label', [ $this, 'render_field' ], static::get_slug() ); }
	}
}
` });
    expect(findEntity(db, { kind: 'setting' }).items.map((s) => s.name).sort()).toEqual(['acme_count', 'acme_title']);
    expect(findEntity(db, { name: 'acme/hero', kind: 'block' }).items[0]!.handlers?.map((h) => h.qname)).toEqual(['Hero::render']);
  });

  test('callbacks handed to settings, meta boxes, widgets and lifecycle hooks', async () => {
    const db = await build({ 'admin.php': `<?php
class Admin {
	public function setup() {
		add_settings_section( 'acme_main', 'Main', array( $this, 'section' ), 'acme' );
		add_settings_field( 'acme_key', 'Key', 'acme_field', 'acme', 'acme_main' );
		register_setting( 'acme', 'acme_key', array( 'sanitize_callback' => array( $this, 'clean' ) ) );
		register_setting( 'acme', 'acme_old', 'acme_clean_old' );
		$args = array( 'type' => 'string', 'sanitize_callback' => array( $this, 'clean_later' ) );
		register_setting( 'acme', 'acme_later', $args );
		add_meta_box( 'acme_box', 'Tasks', array( 'Admin', 'box' ), 'post' );
		wp_add_dashboard_widget( 'acme_widget', 'Tasks', array( $this, 'widget' ), array( $this, 'widget_form' ) );
		register_activation_hook( __FILE__, array( $this, 'activate' ) );
		register_uninstall_hook( __FILE__, 'acme_uninstall' );
		add_meta_box( 'acme_guess', 'Guess', $callback, 'post' );
	}
	public function section() {} public function clean() {} public function clean_later() {} public static function box() {}
	public function widget() {} public function widget_form() {} public function activate() {}
}
function acme_field() {} function acme_clean_old() {} function acme_uninstall() {}
` });
    const handlers = (kind: string, name: string) => findEntity(db, { name, kind }).items[0]?.handlers?.map((h) => h.qname);
    expect(handlers('settings_section', 'acme_main')).toEqual(['Admin::section']);
    expect(handlers('setting', 'acme_key')).toEqual(['Admin::clean', 'acme_field']);
    expect(handlers('setting', 'acme_old')).toEqual(['acme_clean_old']);
    expect(handlers('setting', 'acme_later')).toEqual(['Admin::clean_later']);
    expect(handlers('meta_box', 'acme_box')).toEqual(['Admin::box']);
    expect(handlers('meta_box', 'acme_guess') ?? []).toEqual([]);
    expect(handlers('dashboard_widget', 'acme_widget')).toEqual(['Admin::widget', 'Admin::widget_form']);
    expect(handlers('lifecycle', 'Admin::activate')).toEqual(['Admin::activate']);
    expect(handlers('lifecycle', 'acme_uninstall')).toEqual(['acme_uninstall']);
  });

  test('a block registered by its folder reaches its render callback and its render file', async () => {
    const db = await build({
      'blocks.php': `<?php
register_block_type( __DIR__ . '/blocks/hero' );
register_block_type( __DIR__ . '/build/card', array( 'render_callback' => 'acme_card' ) );
register_block_type( ACME_DIR . 'blocks/quote/block.json', array( 'render_callback' => 'acme_quote' ) );
function acme_card() {} function acme_quote() {}
`,
      'blocks/hero/block.json': '{ "name": "acme/hero", "render": "file:./render.php" }',
      'blocks/hero/render.php': '<?php acme_card();',
      'src/card/block.json': '{ "name": "acme/card" }',
      'blocks/quote/block.json': '{ "name": "acme/quote" }',
    });
    const handlers = (name: string) => findEntity(db, { name, kind: 'block' }).items[0]!.handlers?.map((h) => h.qname);
    expect(handlers('acme/hero')).toEqual(['blocks/hero/render.php']);
    expect(handlers('acme/card')).toEqual(['acme_card']);
    expect(handlers('acme/quote')).toEqual(['acme_quote']);
  });

  test('a WP-CLI table built from a class list names each command and its handler', async () => {
    const db = await build({ 'cli.php': `<?php
final class Health { public static function get_name(): string { return 'health'; } public static function run(): void {} }
final class Cli {
	public function register_commands(): void {
		foreach ( $this->get_commands() as $name => $command ) { \\WP_CLI::add_command( "acme {$name}", $command['callback'] ); }
	}
	private function get_commands(): array {
		$commands = [ Health::class ];
		return array_reduce( $commands, static function ( array $carry, string $class ): array {
			$carry[ $class::get_name() ] = [ 'callback' => [ $class, 'run' ] ];
			return $carry;
		}, [] );
	}
}
` });
    const commands = findEntity(db, { kind: 'cli_command' }).items;
    expect(commands.map((c) => [c.name, c.handlers?.map((h) => h.qname)])).toEqual([['acme health', ['Health::run']]]);
  });

  test('PHP writing Interactivity directives binds to the store, by namespace or by member', async () => {
    const db = await build({
      'src/view.js': `import { store } from '@wordpress/interactivity';\nstore( 'acme/player', { actions: { play() {} }, callbacks: { watchVideo() {} } } );\n`,
      'inc/Player.php': `<?php
final class Player {
	public function wrap( string $html ): string { $p = new WP_HTML_Tag_Processor( $html ); $p->set_attribute( 'data-wp-interactive', '{ "namespace": "acme/player" }' ); return $p->get_updated_html(); }
	public function button( string $html ): string { $p = new WP_HTML_Tag_Processor( $html ); $p->set_attribute( 'data-wp-on--click', 'actions.play' ); return $p->get_updated_html(); }
}
`,
    });
    const wiring = namedEntityWiring(db, 'what wires acme/player');
    expect(wiring.map((e) => e.name)).toEqual(['acme/player']);
    expect(wiring[0]!.symbols.filter((s) => s.edge === 'wordpress:binds').map((s) => s.qname).sort()).toEqual(['Player::button', 'Player::wrap']);
  });
});
