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
