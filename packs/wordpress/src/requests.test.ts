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

describe('request paths that are not written in place', () => {
  const PHP = `<?php
function acme_list() {}
function acme_one() {}
function acme_save() {}
add_action( 'rest_api_init', function () {
  register_rest_route( 'acme/v1', '/tasks', array( array( 'methods' => 'GET', 'callback' => 'acme_list' ), array( 'methods' => 'POST', 'callback' => 'acme_save' ) ) );
  register_rest_route( 'acme/v1', '/tasks/(?P<id>\\d+)', array( 'methods' => 'GET', 'callback' => 'acme_one' ) );
} );`;
  const confidence = (db: GraphDb, caller: string) =>
    (db.db.prepare("SELECT e.confidence FROM edges e JOIN symbols a ON a.id = e.src WHERE e.type = 'wordpress:calls_route' AND a.name = ?").all(caller) as { confidence: number }[]).map((row) => row.confidence);

  test('variables, templates, concatenation and imported constants', async () => {
    const db = await build({
      'acme.php': PHP,
      'src/api.js': `export const BASE = '/acme/v1/tasks';`,
      'src/app.js': `import apiFetch from '@wordpress/api-fetch';
import { BASE } from './api.js';
export function all() { return apiFetch( { path: BASE } ); }
export function one( id ) { const path = \`\${ BASE }/\${ id }\`; return apiFetch( { path } ); }
export function added( id ) { return apiFetch( { path: '/acme/v1/tasks/' + id } ); }
export function save( data ) { return apiFetch( { path: BASE, method: 'POST', data } ); }`,
    });
    expect(requested(db)).toEqual(['added > acme_one', 'all > acme_list', 'one > acme_one', 'save > acme_save']);
    expect(confidence(db, 'all')).toEqual([0.95]);
    // Matched by a route parameter, so less certain than an exact path.
    expect(confidence(db, 'one')).toEqual([0.6]);
  });

  test('fetch, jQuery and axios with a full URL', async () => {
    const db = await build({
      'acme.php': PHP,
      'app.js': `export function load() { return fetch( '/wp-json/acme/v1/tasks?page=2' ); }
export function store( body ) { return fetch( root + 'acme/v1/tasks', { method: 'POST', body } ); }
export function query() { return jQuery.get( settings.root + 'acme/v1/tasks' ); }
export function push( data ) { return axios.post( '/wp-json/acme/v1/tasks', data ); }`,
    });
    expect(requested(db)).toEqual(['load > acme_list', 'push > acme_save', 'query > acme_list', 'store > acme_save']);
  });

  test('RTK Query endpoints under a baseUrl', async () => {
    const db = await build({
      'acme.php': PHP,
      'api.js': `import { createApi, fetchBaseQuery } from '@reduxjs/toolkit/query/react';
export const api = createApi( {
  baseQuery: fetchBaseQuery( { baseUrl: '/wp-json/acme/v1/' } ),
  endpoints: ( builder ) => ( {
    tasks: builder.query( { query: () => 'tasks' } ),
    save: builder.mutation( { query: ( body ) => ( { url: 'tasks', method: 'POST', body } ) } ),
  } ),
} );`,
    });
    const callbacks = [...new Set(requested(db).map((link) => link.split(' > ')[1]))].sort();
    expect(callbacks).toEqual(['acme_list', 'acme_save']);
  });

  test('a path that is only compared, commented out or in another namespace is not a request', async () => {
    const db = await build({
      'acme.php': PHP,
      'app.js': `export function check( path ) { return path === '/acme/v1/tasks' || path.includes( 'acme/v1/tasks' ); }
export function other() { return fetch( '/wp-json/other/v1/tasks' ); }
export function old() { /* fetch( '/wp-json/acme/v1/tasks' ) */ }`,
    });
    expect(requested(db)).toEqual([]);
  });
});
