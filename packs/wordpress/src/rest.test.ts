import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';
import { callers, lookup, shortestPath, resolveHook } from '@saguri/query';

import { runHookPass } from './hooks.ts';
import { runWordPressFacts } from './facts.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Index, then run both WordPress passes in the order the pack declares them. */
async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-wp-rest-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  const db = GraphDb.open({ path: ':memory:', root });
  await index({ root, db, registry: buildRegistry() });
  resolve({ db });
  const facts = runWordPressFacts(db, root);
  const hooks = runHookPass(db);
  // The engine registers the pack's control edge kinds; these tests run the passes directly.
  for (const kind of ['wordpress:calls_route', 'wordpress:dispatches'])
    db.db.run('INSERT OR REPLACE INTO control_kinds VALUES(?, 8)', [kind]);
  return { db, notes: [...facts.notes, ...hooks.notes] };
}

const routes = (db: GraphDb) =>
  db.db
    .prepare(`SELECT name, defined_by, meta FROM entities WHERE kind = 'rest_route' ORDER BY name`)
    .all() as { name: string; defined_by: string | null; meta: string }[];

/** Symbols an entity dispatches to, by qname. */
const dispatched = (db: GraphDb, kind: string, name: string) =>
  (
    db.db
      .prepare(
        `SELECT s.qname FROM entities en JOIN edges e ON e.src = en.id AND e.type = 'wordpress:dispatches'
     JOIN symbols s ON s.id = e.dst WHERE en.kind = ? AND en.name = ? ORDER BY s.qname`,
      )
      .all(kind, name) as { qname: string }[]
  ).map((r) => r.qname);

const entryKinds = (db: GraphDb, qname: string) =>
  (
    db.db
      .prepare(
        `SELECT ep.kind FROM entry_points ep JOIN symbols s ON s.id = ep.symbol_id WHERE s.qname = ? ORDER BY ep.kind`,
      )
      .all(qname) as { kind: string }[]
  ).map((r) => r.kind);

/** `caller > callback` for every request linked to a REST callback. */
const requested = (db: GraphDb) =>
  (
    db.db
      .prepare(
        `SELECT a.name || ' > ' || b.name AS link FROM edges e JOIN symbols a ON a.id = e.src JOIN symbols b ON b.id = e.dst
     WHERE e.type = 'wordpress:calls_route' ORDER BY link`,
      )
      .all() as { link: string }[]
  ).map((row) => row.link);

test('a hook handler on a variable is the method of the class it holds, not of another with that name', async () => {
  const { db } = await build({
    'log.php': `<?php class Log { public function start() {} }`,
    'job.php': `<?php class Job { public function start() {} }`,
    'boot.php': `<?php function boot() { $job = new Job(); add_action( 'init', [ $job, 'start' ] ); }`,
  });
  expect(resolveHook(db, 'init')[0]!.handlers.map((handler) => [handler.qname, handler.confidence])).toEqual([
    ['Job::start', 0.85],
  ]);
});

describe('naming a method or class without calling it', () => {
  const users = (db: GraphDb, name: string) =>
    callers(db, lookup(db, name)!).items.map((item) => `${item.qname} ${item.type}`);

  test('names the code that hands it over, unless a route or hook already does', async () => {
    const { db } = await build({
      'api.php': `<?php
class Api {
  public function boot() { add_action( 'rest_api_init', [ $this, 'routes' ] ); }
  public function routes() {
    register_rest_route( 'acme/v1', '/items', [ 'callback' => [ $this, 'items' ] ] );
    register_rest_route( $this->space, '/' . $this->base, [ 'callback' => [ $this, 'other' ] ] );
    $this->direct();
    $this->retry( 3, [ 'using' => [ $this, 'direct' ] ] );
  }
  public function items() {}
  public function other() {}
  public function direct() {}
}`,
    });
    expect(users(db, 'other')).toEqual(['Api::routes reads']);
    expect(users(db, 'direct')).toEqual(['Api::routes calls']);
    expect(users(db, 'items')).toEqual([]);
    expect(users(db, 'routes')).toEqual([]);
  });

  test("a class written as Name::class is named there, and never mistaken for another plugin's class", async () => {
    const { db } = await build({
      'widget.php': `<?php namespace Acme; class Widget {}`,
      'other.php': `<?php namespace Other; class Secure {}`,
      'boot.php': `<?php namespace Site; use Acme\\Widget;
function boot( $c ) { $c->get( Widget::class ); $c->get( \\Vendor\\Secure::class ); $c->get( Secure::class ); }`,
    });
    expect(users(db, 'Acme\\Widget')).toEqual(['Site\\boot reads']);
    expect(users(db, 'Other\\Secure')).toEqual([]);
  });
});

describe('REST routes', () => {
  test('a [$this, method] callback links the route, and apiFetch reaches it', async () => {
    const { db } = await build({
      'items.php': `<?php
namespace Acme;
class Items_Controller {
  public function register_routes() {
    register_rest_route( 'acme/v1', '/items', [
      'methods' => 'GET',
      'callback' => [ $this, 'get_items' ],
      'permission_callback' => [ $this, 'can_read' ],
    ] );
  }
  public function get_items() {}
  public function can_read() {}
}`,
      'items.js': `import apiFetch from '@wordpress/api-fetch';
export function loadItems() { return apiFetch( { path: '/acme/v1/items' } ); }`,
    });
    try {
      expect(dispatched(db, 'rest_route', '/acme/v1/items')).toEqual([
        'Acme\\Items_Controller::can_read',
        'Acme\\Items_Controller::get_items',
      ]);
      expect(entryKinds(db, 'Acme\\Items_Controller::get_items')).toContain('wordpress:rest_route');
      expect(entryKinds(db, 'Acme\\Items_Controller::can_read')).toContain('wordpress:rest_route');
      const from = lookup(db, 'loadItems')!;
      const to = lookup(db, 'Acme\\Items_Controller::get_items')!;
      expect(shortestPath(db, from, to)).toBeTruthy();
    } finally {
      db.close();
    }
  });

  test('a request path built from constants and templates, or written as a /wp-json/ URL, reaches its callback', async () => {
    const { db } = await build({
      'acme.php': `<?php
function acme_get_task() {}
function acme_save_task() {}
register_rest_route( 'acme/v1', '/tasks/(?P<id>\\d+)', array(
  array( 'methods' => 'GET', 'callback' => 'acme_get_task' ),
  array( 'methods' => 'POST', 'callback' => 'acme_save_task' ),
) );`,
      'paths.js': `export const BASE = '/acme/v1/tasks';`,
      'tasks.js': `import apiFetch from '@wordpress/api-fetch';
import { BASE } from './paths.js';
const LOCAL = '/acme/v1/tasks';
export function getTask( id ) { const path = \`\${ BASE }/\${ id }\`; return apiFetch( { path } ); }
export function openTask( id ) { return apiFetch( { path: \`\${ LOCAL }/\${ id }\` } ); }
export function loadTask( id ) { return fetch( \`/wp-json/acme/v1/tasks/\${ id }\` ); }
export function saveTask( id ) { return fetch( \`https://example.com/wp-json/acme/v1/tasks/\${ id }\`, { method: 'POST' } ); }
export function props( { LOCAL, id } ) { return apiFetch( { path: \`\${ LOCAL }/\${ id }\` } ); }
export const arrow = LOCAL => apiFetch( { path: \`\${ LOCAL }/1\` } );
export function parameter( LOCAL, id ) { return apiFetch( { path: \`\${ LOCAL }/\${ id }\` } ); }
export function otherPath( id ) { const path = \`/acme/v1/people/\${ id }\`; return apiFetch( { path } ); }
export function changingPath( id ) { let path = '/acme/v1/tasks/1'; path = id; return apiFetch( { path } ); }`,
    });
    try {
      expect(requested(db)).toEqual([
        'getTask > acme_get_task',
        'loadTask > acme_get_task',
        'openTask > acme_get_task',
        'saveTask > acme_save_task',
      ]);
    } finally {
      db.close();
    }
  });

  test('routes returned as a list and registered in a loop each keep their own callback', async () => {
    const { db } = await build({
      'routes.php': `<?php
class Acme_Routes {
  public function routes() {
    return array(
      array( 'route' => '/tasks', 'args' => array( 'methods' => 'GET', 'callback' => array( $this, 'list_tasks' ) ) ),
      array( 'route' => '/people', 'args' => array( 'methods' => 'GET', 'callback' => array( $this, 'list_people' ) ) ),
    );
  }
  public function register() {
    foreach ( $this->routes() as $route ) {
      register_rest_route( 'acme/v1', $route['route'], $route['args'] );
    }
  }
  public function list_tasks() {}
  public function list_people() {}
}`,
    });
    try {
      expect(routes(db).map((route) => route.name)).toEqual(['/acme/v1/people', '/acme/v1/tasks']);
      expect(dispatched(db, 'rest_route', '/acme/v1/tasks')).toEqual(['Acme_Routes::list_tasks']);
      expect(dispatched(db, 'rest_route', '/acme/v1/people')).toEqual(['Acme_Routes::list_people']);
    } finally {
      db.close();
    }
  });

  test('a request reaches the callback of its own HTTP method, and every callback when its method is unknown', async () => {
    const { db } = await build({
      'tasks.php': `<?php
function all_tasks() {}
function add_task() {}
function edit_task() {}
register_rest_route( 'acme/v1', '/tasks', array(
  array( 'methods' => WP_REST_Server::READABLE, 'callback' => 'all_tasks' ),
  array( 'methods' => 'POST', 'callback' => 'add_task' ),
  array( 'methods' => array( 'PUT', 'PATCH' ), 'callback' => 'edit_task' ),
) );`,
      'tasks.js': `import apiFetch from '@wordpress/api-fetch';
export function list() { return apiFetch( { path: '/acme/v1/tasks' } ); }
export function add( data ) { return apiFetch( { path: '/acme/v1/tasks', method: 'POST', data } ); }
export function edit( data ) { return apiFetch( { path: '/acme/v1/tasks', method: 'PUT', data } ); }
export function send( method ) { return apiFetch( { path: '/acme/v1/tasks', method } ); }
export function pass( options ) { return apiFetch( { path: '/acme/v1/tasks', ...options } ); }`,
    });
    try {
      expect(requested(db)).toEqual([
        'add > add_task',
        'edit > edit_task',
        'list > all_tasks',
        'pass > add_task',
        'pass > all_tasks',
        'pass > edit_task',
        'send > add_task',
        'send > all_tasks',
        'send > edit_task',
      ]);
    } finally {
      db.close();
    }
  });

  test('one literal route is one entity', async () => {
    const { db } = await build({
      'r.php': `<?php function reg() { register_rest_route( 'acme/v1', '/items', [ 'callback' => 'acme_items' ] ); }
function acme_items() {}`,
    });
    try {
      const found = routes(db);
      expect(found.map((r) => r.name)).toEqual(['/acme/v1/items']);
      const meta = JSON.parse(found[0]!.meta);
      expect(meta.namespace).toBe('acme/v1');
      expect(meta.route).toBe('/items');
      expect(dispatched(db, 'rest_route', '/acme/v1/items')).toEqual(['acme_items']);
    } finally {
      db.close();
    }
  });

  test('a namespace built from properties with literal defaults folds to the route', async () => {
    // The WP_REST_Controller shape: namespace and version as properties, the
    // route options as a list of option sets.
    const { db, notes } = await build({
      'ExampleRESTController.php': `<?php
namespace ProjectName\\Features\\Modules\\REST;
class ExampleRESTController extends \\WP_REST_Controller {
  protected $namespace = 'project-name-features';
  protected $version = '1';
  protected $rest_base = 'example';
  public function register_routes() {
    register_rest_route(
      $this->namespace . '/v' . $this->version,
      '/' . $this->rest_base,
      array(
        array(
          'methods'             => 'GET',
          'callback'            => array( $this, 'get_items' ),
          'permission_callback' => array( $this, 'get_items_permissions_check' ),
        ),
        array(
          'methods'  => 'POST',
          'callback' => array( $this, 'create_item' ),
        ),
      )
    );
  }
  public function get_items( $request ) {}
  public function get_items_permissions_check( $request ) {}
  public function create_item( $request ) {}
}`,
    });
    try {
      expect(routes(db).map((r) => r.name)).toEqual(['/project-name-features/v1/example']);
      const cls = 'ProjectName\\Features\\Modules\\REST\\ExampleRESTController';
      expect(dispatched(db, 'rest_route', '/project-name-features/v1/example')).toEqual([
        `${cls}::create_item`,
        `${cls}::get_items`,
        `${cls}::get_items_permissions_check`,
      ]);
      expect(JSON.parse(routes(db)[0]!.meta).methods).toEqual(['GET', 'POST']);
      expect(notes.filter((n) => n.includes('register_rest_route'))).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('a property default inherited from a parent class folds too', async () => {
    const { db } = await build({
      'base.php': `<?php abstract class Base_Controller { protected $namespace = 'acme/v1'; }`,
      'child.php': `<?php class Child_Controller extends Base_Controller {
  public function register_routes() { register_rest_route( $this->namespace, '/child', [ 'callback' => [ $this, 'get' ] ] ); }
  public function get() {}
}`,
    });
    try {
      expect(routes(db).map((r) => r.name)).toEqual(['/acme/v1/child']);
      expect(dispatched(db, 'rest_route', '/acme/v1/child')).toEqual(['Child_Controller::get']);
    } finally {
      db.close();
    }
  });

  test('a parent default a subclass constructor reassigns is not folded', async () => {
    const { db } = await build({
      'base.php': `<?php class Sub_Base {
  protected $namespace = 'acme/v1';
  public function register_routes() { register_rest_route( $this->namespace, '/items', [ 'callback' => [ $this, 'get' ] ] ); }
  public function get() {}
}`,
      'child.php': `<?php class Sub_Child extends Sub_Base {
  public function __construct() { parent::__construct(); $this->namespace = 'acme/v2'; }
}`,
    });
    try {
      expect(routes(db).map((r) => r.name)).toEqual(['/*/items']);
    } finally {
      db.close();
    }
  });

  test('a parent default a subclass redeclares differently is not folded; an equal one still folds', async () => {
    const { db } = await build({
      'base.php': `<?php class Redecl_Base {
  protected $namespace = 'acme/v1';
  public function register_routes() { register_rest_route( $this->namespace, '/items', [ 'callback' => [ $this, 'get' ] ] ); }
  public function get() {}
}
class Same_Base {
  protected $namespace = 'same/v1';
  public function register_routes() { register_rest_route( $this->namespace, '/same', [ 'callback' => [ $this, 'get' ] ] ); }
  public function get() {}
}`,
      'child.php': `<?php class Redecl_Child extends Redecl_Base { protected $namespace = 'acme/v2'; }
class Same_Child extends Same_Base { protected $namespace = 'same/v1'; }`,
    });
    try {
      expect(routes(db).map((r) => r.name)).toEqual(['/*/items', '/same/v1/same']);
    } finally {
      db.close();
    }
  });

  test('a property the class reassigns is not folded; the route is kept as a pattern', async () => {
    const { db } = await build({
      'c.php': `<?php class Reassigned {
  protected $namespace = 'declared';
  public function __construct() { $this->namespace = 'acme'; }
  public function register_routes() { register_rest_route( $this->namespace . '/v1', '/items', [ 'callback' => [ $this, 'get' ] ] ); }
  public function get() {}
}`,
      'c.js': `import apiFetch from '@wordpress/api-fetch';
export function load() { return apiFetch( { path: '/acme/v1/items' } ); }`,
    });
    try {
      const found = routes(db);
      expect(found.map((r) => r.name)).toEqual(['/*/v1/items']);
      expect(JSON.parse(found[0]!.meta).pattern).toBe(true);
      expect(dispatched(db, 'rest_route', '/*/v1/items')).toEqual(['Reassigned::get']);
      // A pattern still links a request it matches, at reduced confidence.
      const edge = db.db
        .prepare(`SELECT confidence FROM edges WHERE src = ? AND dst = ? AND type = 'wordpress:calls_route'`)
        .get(lookup(db, 'load')!, lookup(db, 'Reassigned::get')!) as { confidence: number } | undefined;
      expect(edge!.confidence < 0.95).toBe(true);
    } finally {
      db.close();
    }
  });

  test('a namespace that is only a reassigned property is kept as a pattern route', async () => {
    const { db } = await build({
      'c.php': `<?php class Ctor_Namespace {
  protected $namespace;
  public function __construct() { $this->namespace = 'acme/v1'; }
  public function register_routes() { register_rest_route( $this->namespace, '/items', [ 'callback' => [ $this, 'get' ] ] ); }
  public function get() {}
}`,
      'c.js': `import apiFetch from '@wordpress/api-fetch';
export function load() { return apiFetch( { path: '/acme/v1/items' } ); }`,
    });
    try {
      expect(routes(db).map((r) => r.name)).toEqual(['/*/items']);
      expect(shortestPath(db, lookup(db, 'load')!, lookup(db, 'Ctor_Namespace::get')!)).toBeTruthy();
    } finally {
      db.close();
    }
  });

  test('an unknown suffix may be empty when a pattern route matches a request', async () => {
    const { db } = await build({
      'c.php': `<?php class Suffix_Routes {
  protected $suffix = '';
  public function __construct( $s ) { $this->suffix = $s; }
  public function register_routes() { register_rest_route( 'acme/v1', '/items' . $this->suffix, [ 'callback' => [ $this, 'get' ] ] ); }
  public function get() {}
}`,
      'c.js': `import apiFetch from '@wordpress/api-fetch';
export function load() { return apiFetch( { path: '/acme/v1/items' } ); }`,
    });
    try {
      expect(routes(db).map((r) => r.name)).toEqual(['/acme/v1/items*']);
      expect(shortestPath(db, lookup(db, 'load')!, lookup(db, 'Suffix_Routes::get')!)).toBeTruthy();
    } finally {
      db.close();
    }
  });

  test('a [$this, method] callback inherited from a base controller resolves to the base', async () => {
    const { db } = await build({
      'base.php': `<?php abstract class Base_Rest { public function get_items() {} }`,
      'other.php': `<?php class Other_Rest { public function get_items() {} }`,
      'child.php': `<?php class Child_Rest extends Base_Rest {
  public function register_routes() { register_rest_route( 'acme/v1', '/inherited', [ 'callback' => [ $this, 'get_items' ] ] ); }
}`,
    });
    try {
      expect(dispatched(db, 'rest_route', '/acme/v1/inherited')).toEqual(['Base_Rest::get_items']);
    } finally {
      db.close();
    }
  });

  test('an inherited callback follows PHP precedence: used trait, then parent, never an interface', async () => {
    const { db } = await build({
      'base.php': `<?php abstract class Prec_Base { public function get_items() {} public function create_item() {} }`,
      'iface.php': `<?php interface A_Endpoint { public function get_items(); public function create_item(); }`,
      'trait.php': `<?php trait Prec_Methods { public function get_items() {} }`,
      'other.php': `<?php class Prec_Other { public function get_items() {} public function create_item() {} }`,
      'child.php': `<?php class Prec_Child extends Prec_Base implements A_Endpoint {
  use Prec_Methods;
  public function register_routes() {
    register_rest_route( 'acme/v1', '/prec', [ 'callback' => [ $this, 'get_items' ] ] );
    register_rest_route( 'acme/v1', '/prec2', [ 'callback' => [ $this, 'create_item' ] ] );
  }
}`,
    });
    try {
      expect(dispatched(db, 'rest_route', '/acme/v1/prec')).toEqual(['Prec_Methods::get_items']);
      expect(dispatched(db, 'rest_route', '/acme/v1/prec2')).toEqual(['Prec_Base::create_item']);
    } finally {
      db.close();
    }
  });

  test('a [Child::class, method] callback finds the method on its parent', async () => {
    const { db } = await build({
      'c.php': `<?php
class Static_Base { public static function get_items() {} }
class Static_Other { public static function get_items() {} }
class Static_Child extends Static_Base {}
function reg_static() { register_rest_route( 'acme/v1', '/static', [ 'callback' => [ Static_Child::class, 'get_items' ] ] ); }`,
    });
    try {
      expect(dispatched(db, 'rest_route', '/acme/v1/static')).toEqual(['Static_Base::get_items']);
    } finally {
      db.close();
    }
  });

  test('a [$this, method] callback registered in a trait resolves to the class using it', async () => {
    const { db } = await build({
      't.php': `<?php trait Registers_Routes {
  public function register_routes() { register_rest_route( 'acme/v1', '/trait', [ 'callback' => [ $this, 'get' ] ] ); }
}
class Uses_Trait { use Registers_Routes; public function get() {} }
class Unrelated_Get { public function get() {} }`,
    });
    try {
      expect(dispatched(db, 'rest_route', '/acme/v1/trait')).toEqual(['Uses_Trait::get']);
    } finally {
      db.close();
    }
  });

  test('a Child::method string callback finds the method on its parent', async () => {
    const { db } = await build({
      'c.php': `<?php
class Str_Base { public static function get() {} }
class Str_Other { public static function get() {} }
class Str_Child extends Str_Base {}
function reg_str() { register_rest_route( 'acme/v1', '/str', [ 'callback' => 'Str_Child::get' ] ); }`,
    });
    try {
      expect(dispatched(db, 'rest_route', '/acme/v1/str')).toEqual(['Str_Base::get']);
    } finally {
      db.close();
    }
  });

  test('a namespace passed in as a variable keeps the route as a pattern', async () => {
    const { db } = await build({
      'c.php': `<?php function reg_ns( $namespace ) { register_rest_route( $namespace, '/items', [ 'callback' => 'var_items' ] ); }
function var_items() {}`,
    });
    try {
      expect(routes(db).map((r) => r.name)).toEqual(['/*/items']);
      expect(dispatched(db, 'rest_route', '/*/items')).toEqual(['var_items']);
    } finally {
      db.close();
    }
  });

  test('a [Foo::class, method] callback resolves through the namespace', async () => {
    const { db } = await build({
      'c.php': `<?php
namespace Acme;
class Items { public static function get() {} }
class Other { public static function get() {} }
function reg() {
  register_rest_route( 'acme/v1', '/cls', [ 'callback' => [ Items::class, 'get' ] ] );
  add_shortcode( 'acme_items', [ Items::class, 'get' ] );
}`,
    });
    try {
      expect(dispatched(db, 'rest_route', '/acme/v1/cls')).toEqual(['Acme\\Items::get']);
      expect(dispatched(db, 'shortcode', 'acme_items')).toEqual(['Acme\\Items::get']);
    } finally {
      db.close();
    }
  });

  test('a route registered from a closure inside a class resolves $this to that class', async () => {
    const { db } = await build({
      'k.php': `<?php class Closure_Routes {
  public function boot() {
    add_action( 'rest_api_init', function () {
      register_rest_route( 'acme/v1', '/k', [ 'callback' => [ $this, 'handle' ] ] );
    } );
  }
  public function handle() {}
}
class Other { public function handle() {} }`,
    });
    try {
      expect(dispatched(db, 'rest_route', '/acme/v1/k')).toEqual(['Closure_Routes::handle']);
    } finally {
      db.close();
    }
  });
});

test('a jQuery request fires the AJAX hook its action names, when something handles it', async () => {
  const { db } = await build({
    'acme.php': `<?php
add_action( 'wp_ajax_acme_save_note', 'acme_save_note' );
add_action( 'wp_ajax_nopriv_acme_save_note', 'acme_save_note' );
add_action( 'admin_post_acme_export', 'acme_export' );
add_action( "wp_ajax_{$type}", 'acme_any' );
function acme_save_note() {}
function acme_export() {}
function acme_any() {}`,
    'note.js': `const EXPORT = 'acme_export';
export function saveNote( text ) { return jQuery.post( ajaxurl, { action: 'acme_save_note', text } ); }
export function exportNotes() { return $.ajax( { url: exportUrl, data: { action: EXPORT } } ); }
export function any( type ) { return jQuery.post( ajaxurl, { action: \`\${ type }\` } ); }
export function unknown() { return jQuery.post( ajaxurl, { action: 'acme_unknown' } ); }
export function notJQuery( client ) { return client.post( ajaxurl, { action: 'acme_save_note' } ); }`,
  });
  try {
    const fired = db.db
      .prepare(
        `SELECT s.name || ' > ' || en.name AS link FROM edges e JOIN symbols s ON s.id = e.src JOIN entities en ON en.id = e.dst
      WHERE e.type = 'wp:fires' ORDER BY link`,
      )
      .all() as { link: string }[];
    expect(fired.map((row) => row.link)).toEqual([
      'exportNotes > admin_post_acme_export',
      'saveNote > wp_ajax_acme_save_note',
      'saveNote > wp_ajax_nopriv_acme_save_note',
    ]);
  } finally {
    db.close();
  }
});

describe('shortcodes and blocks', () => {
  test('callbacks handed to settings, meta boxes, widgets, lifecycle hooks and blocks are linked', async () => {
    const { db } = await build({
      'admin.php': `<?php
class Admin {
  public function setup() {
    add_settings_section( 'acme_main', 'Main', array( $this, 'section' ), 'acme' );
    add_settings_field( 'acme_key', 'Key', 'acme_field', 'acme', 'acme_main' );
    register_setting( 'acme', 'acme_new', array( 'sanitize_callback' => array( $this, 'clean' ) ) );
    register_setting( 'acme', 'acme_old', 'acme_clean_old' );
    add_meta_box( 'acme_box', 'Tasks', array( 'Admin', 'box' ), 'post' );
    wp_add_dashboard_widget( 'acme_widget', 'Tasks', array( $this, 'widget' ), array( $this, 'widget_form' ) );
    register_activation_hook( __FILE__, array( $this, 'activate' ) );
    register_uninstall_hook( __FILE__, 'acme_uninstall' );
    register_block_type( 'acme/card', array( 'render_callback' => array( $this, 'card' ) ) );
    add_meta_box( 'acme_unknown', 'Unknown', $callback, 'post' );
  }
  public function section() {} public function clean() {} public static function box() {} public function widget() {}
  public function widget_form() {} public function activate() {} public function card() {}
}
function acme_field() {} function acme_clean_old() {} function acme_uninstall() {}`,
      'block.json': '{ "name": "acme/hero", "render": "file:./render.php" }',
      'render.php': '<?php acme_field();',
    });
    try {
      const links = db.db
        .prepare(
          `SELECT en.kind || ' ' || en.name || ' > ' || s.qname AS link FROM edges e JOIN entities en ON en.id = e.src JOIN symbols s ON s.id = e.dst
        WHERE e.type = 'wordpress:dispatches' ORDER BY link`,
        )
        .all() as { link: string }[];
      expect(links.map((row) => row.link)).toEqual([
        'block acme/card > Admin::card',
        'block acme/hero > render.php',
        'dashboard_widget acme_widget > Admin::widget',
        'dashboard_widget acme_widget > Admin::widget_form',
        'lifecycle Admin::activate > Admin::activate',
        'lifecycle acme_uninstall > acme_uninstall',
        'meta_box acme_box > Admin::box',
        'setting acme_key > acme_field',
        'setting acme_new > Admin::clean',
        'setting acme_old > acme_clean_old',
        'settings_section acme_main > Admin::section',
      ]);
      expect(
        db.db
          .prepare(
            "SELECT s.qname FROM entry_points p JOIN symbols s ON s.id = p.symbol_id WHERE p.kind = 'wordpress:block_render' ORDER BY 1",
          )
          .all(),
      ).toEqual([{ qname: 'Admin::card' }, { qname: 'render.php' }]);
    } finally {
      db.close();
    }
  });

  test('a [$this, method] shortcode callback is linked', async () => {
    const { db } = await build({
      's.php': `<?php class Author_Bio {
  public function __construct() { add_shortcode( 'elementary_author_bio', [ $this, 'render' ] ); }
  public function render( $atts ) { return ''; }
}`,
    });
    try {
      expect(dispatched(db, 'shortcode', 'elementary_author_bio')).toEqual(['Author_Bio::render']);
      expect(entryKinds(db, 'Author_Bio::render')).toContain('wordpress:shortcode');
      expect(
        (db.db.prepare(`SELECT count(*) n FROM entities WHERE kind = 'shortcode'`).get() as { n: number }).n,
      ).toBe(1);
    } finally {
      db.close();
    }
  });

  test('a [$this, method] block render callback is an entry point', async () => {
    const { db } = await build({
      'b.php': `<?php class Block_Reg {
  public function register() { register_block_type( 'acme/card', [ 'render_callback' => [ $this, 'render' ] ] ); }
  public function render( $attributes ) { return ''; }
}`,
    });
    try {
      expect(entryKinds(db, 'Block_Reg::render')).toContain('wordpress:block_render');
    } finally {
      db.close();
    }
  });
});

describe('hook names built from properties', () => {
  test('a hook name concatenated from a property default and a literal folds', async () => {
    const { db } = await build({
      'h.php': `<?php class Prefixed {
  protected $prefix = 'acme';
  public function boot() { add_action( $this->prefix . '_ready', [ $this, 'go' ] ); }
  public function fire() { do_action( 'acme_ready' ); }
  public function go() {}
}`,
    });
    try {
      expect(resolveHook(db, 'acme_ready')[0]!.handlers.map((h) => h.qname)).toEqual(['Prefixed::go']);
    } finally {
      db.close();
    }
  });

  test('a [$this, method] hook callback inside a closure resolves to the enclosing class', async () => {
    const { db } = await build({
      'h.php': `<?php class Late_Boot {
  public function boot() { add_action( 'init', function () { add_action( 'wp_loaded', [ $this, 'ready' ] ); } ); }
  public function ready() {}
}
class Unrelated { public function ready() {} }`,
    });
    try {
      expect(resolveHook(db, 'wp_loaded')[0]!.handlers.map((h) => h.qname)).toEqual(['Late_Boot::ready']);
    } finally {
      db.close();
    }
  });

  test('a hook name from a property the class reassigns is not folded', async () => {
    const { db } = await build({
      'h.php': `<?php class Changing {
  protected $prefix = 'old';
  public function __construct( $p ) { $this->prefix = $p; }
  public function boot() { add_action( $this->prefix . '_ready', [ $this, 'go' ] ); }
  public function go() {}
}`,
    });
    try {
      expect(
        db.db.prepare(`SELECT name FROM entities WHERE kind = 'action' AND name LIKE 'old%'`).all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });
});
