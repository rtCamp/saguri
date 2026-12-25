import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';

import { runHookPass } from './hooks.ts';
import { runWordPressFacts } from './facts.ts';

const open: { db: GraphDb; root: string }[] = [];
afterEach(() => {
  for (const { db, root } of open.splice(0)) { db.close(); rmSync(root, { recursive: true, force: true }); }
});

async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-wp-requests-'));
  for (const [path, content] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); }
  const db = GraphDb.open({ path: ':memory:', root });
  open.push({ db, root });
  await index({ root, db, registry: buildRegistry() });
  resolve({ db });
  runWordPressFacts(db, root);
  runHookPass(db);
  return db;
}

/** `caller > callback` for every request linked to a REST callback. */
const requested = (db: GraphDb) =>
  (db.db.prepare(`SELECT a.name || ' > ' || b.name AS link FROM edges e JOIN symbols a ON a.id = e.src JOIN symbols b ON b.id = e.dst
     WHERE e.type = 'wordpress:calls_route' ORDER BY link`).all() as { link: string }[]).map((row) => row.link);

const TASKS = `<?php
class Acme_Tasks {
  public function register() {
    register_rest_route( 'acme/v1', '/tasks', array(
      array( 'methods' => WP_REST_Server::READABLE, 'callback' => array( $this, 'all' ) ),
      array( 'methods' => \\WP_REST_Server::CREATABLE, 'callback' => array( $this, 'create' ) ),
      'schema' => array( $this, 'schema' ),
    ) );
    register_rest_route( 'acme/v1', '/tasks/(?P<id>[\\d]+)', array(
      array( 'callback' => array( $this, 'one' ) ),
      array( 'methods' => array( 'PUT', 'PATCH' ), 'callback' => array( $this, 'edit' ) ),
      array( 'methods' => 'DELETE', 'callback' => array( $this, 'remove' ) ),
    ) );
  }
  public function all() {}
  public function create() {}
  public function one() {}
  public function edit() {}
  public function remove() {}
  public function schema() {}
}`;

describe('REST requests', () => {
  test('a request reaches the callback of its own HTTP method', async () => {
    const db = await build({
      'tasks.php': TASKS,
      'tasks.js': `import apiFetch from '@wordpress/api-fetch';
export function list() { return apiFetch( { path: '/acme/v1/tasks' } ); }
export function add( data ) { return apiFetch( { path: '/acme/v1/tasks', method: 'POST', data } ); }
export function open( id ) { return apiFetch( { path: \`/acme/v1/tasks/\${ id }\` } ); }
export function change( id, data ) { return apiFetch( { path: \`/acme/v1/tasks/\${ id }\`, method: 'patch', data } ); }
export function drop( id ) { return apiFetch( { path: \`/acme/v1/tasks/\${ id }\`, method: 'DELETE', data: { method: 'GET' } } ); }`,
    });
    expect(requested(db)).toEqual(['add > create', 'change > edit', 'drop > remove', 'list > all', 'open > one']);
  });

  test('a method that cannot be read keeps every callback of the route', async () => {
    const db = await build({
      'tasks.php': TASKS,
      'tasks.js': `import apiFetch from '@wordpress/api-fetch';
export function send( method ) { return apiFetch( { path: '/acme/v1/tasks', method } ); }
export function pass( options ) { return apiFetch( { path: '/acme/v1/tasks', ...options } ); }`,
    });
    expect(requested(db)).toEqual(['pass > all', 'pass > create', 'send > all', 'send > create']);
  });

  test('a route records every method it answers', async () => {
    const db = await build({ 'tasks.php': TASKS });
    const methods = (db.db.prepare("SELECT json_extract(meta, '$.methods') AS methods FROM entities WHERE kind = 'rest_route' ORDER BY name").all() as { methods: string }[]).map((row) => JSON.parse(row.methods));
    expect(methods).toEqual([['GET', 'POST'], ['DELETE', 'GET', 'PATCH', 'PUT']]);
  });
});

/** `METHODS path > callback` for every callback of every route. */
const routes = (db: GraphDb) =>
  (db.db.prepare(`SELECT en.name, s.name AS callback, json_extract(en.meta, '$.methods') AS methods, ROUND(e.confidence, 2) AS confidence FROM entities en
     JOIN edges e ON e.src = en.id AND e.type = 'wordpress:dispatches' JOIN symbols s ON s.id = e.dst WHERE en.kind = 'rest_route' ORDER BY en.name, s.name`).all() as { name: string; callback: string; methods: string }[])
    .map((row) => `${JSON.parse(row.methods).join('|')} ${row.name} > ${row.callback}`);

describe('REST routes kept in a list', () => {
  test('rows a method returns become one route each', async () => {
    const db = await build({
      'routes.php': `<?php
class Acme_Routes {
  const BASE = 'acme/v1';
  public function routes() {
    return array(
      array( 'route' => '/tasks', 'args' => array( 'methods' => 'GET', 'callback' => array( $this, 'tasks' ) ) ),
      array( 'route' => '/people', 'args' => array( 'methods' => 'POST', 'callback' => array( $this, 'people' ), 'permission_callback' => '__return_true' ) ),
    );
  }
  public function register() {
    foreach ( $this->routes() as $route ) {
      register_rest_route( self::BASE, $route['route'], $route['args'] );
    }
  }
  public function tasks() {}
  public function people() {}
}`,
      'app.js': `import apiFetch from '@wordpress/api-fetch';
export function load() { return apiFetch( { path: '/acme/v1/tasks' } ); }`,
    });
    expect(routes(db)).toEqual(['POST /acme/v1/people > people', 'GET /acme/v1/tasks > tasks']);
    expect(requested(db)).toEqual(['load > tasks']);
  });

  test('a base class registers the rows each of its subclasses declares', async () => {
    const db = await build({
      'base.php': `<?php
abstract class Acme_Base {
  abstract protected function get_routes();
  public function register() {
    foreach ( $this->get_routes() as $path => $args ) {
      register_rest_route( 'acme/v1', $path, $args );
    }
  }
}`,
      'tasks.php': `<?php
class Acme_Tasks extends Acme_Base {
  protected function get_routes() {
    return [ '/tasks' => [ 'methods' => 'GET', 'callback' => [ $this, 'show' ] ] ];
  }
  public function show() {}
}`,
      'notes.php': `<?php
class Acme_Notes extends Acme_Base {
  protected function get_routes() {
    return [ '/notes' => [ 'methods' => 'POST', 'callback' => [ $this, 'save' ] ] ];
  }
  public function save() {}
}`,
    });
    expect(routes(db)).toEqual(['POST /acme/v1/notes > save', 'GET /acme/v1/tasks > show']);
  });

  test('rows that are not read stay one unknown route', async () => {
    const db = await build({
      'routes.php': `<?php
function acme_register( $routes ) {
  foreach ( $routes as $route ) {
    register_rest_route( 'acme/v1', $route['route'], $route['args'] );
  }
}`,
    });
    const names = (db.db.prepare("SELECT name FROM entities WHERE kind = 'rest_route'").all() as { name: string }[]).map((row) => row.name);
    expect(names).toEqual(['/acme/v1/*']);
  });
});
