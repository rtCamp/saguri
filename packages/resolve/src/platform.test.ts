import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';

import { resolve, type PlatformDeclarations } from './index.ts';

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
      ['host_get', 'function'],
      ['host_url', 'function'],
      ['Host_Error', 'class'],
      ['Host_Registry', 'class'],
      ['Host_Widget', 'class'],
    ]),
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build(files: Record<string, string>, platforms: readonly PlatformDeclarations[] = [host]) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-platform-'));
  dirs.push(root);
  const write = (more: Record<string, string>) => {
    for (const [path, content] of Object.entries(more)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
  };
  write(files);
  const registry = buildRegistry();
  const db = GraphDb.open({ path: ':memory:', root });
  await index({ root, db, registry });
  const report = resolve({ db, platforms });
  /** Edit files and re-resolve only what changed, as the engine does. */
  const update = async (more: Record<string, string>) => {
    write(more);
    const changed = await index({ root, db, registry });
    return resolve({ db, platforms, files: changed.changedPaths });
  };
  return { db, report, update };
}

const platform = (db: GraphDb, name: string, receiver: string | null = null) =>
  db.db
    .query<{ p: string | null }, [string, string | null, string | null]>(
      `SELECT json_extract(meta, '$.platform.qname') p FROM refs WHERE name = ? AND (receiver IS ? OR receiver = ?) LIMIT 1`,
    )
    .get(name, receiver, receiver)?.p ?? null;

const leaves = (db: GraphDb, from: string) =>
  db.db
    .query<{ dst: string; kind: string; confidence: number }, [string]>(
      `SELECT e.dst, json_extract(e.meta, '$.kind') kind, e.confidence FROM edges e JOIN symbols s ON s.id = e.src
      WHERE s.qname = ? AND e.type = 'platform' ORDER BY e.dst`,
    )
    .all(from);

describe('platform catalogs', () => {
  test('calls into the platform end at leaves instead of staying unresolved', async () => {
    const { db, report } = await build({
      'plugin.php': `<?php
host_hook( 'init', 'boot' );
function boot() {
  echo host_escape( host_url( 'x' ) );
  $r = Host_Registry::get_instance();
  return new Host_Error( nothing_declares_this() );
}`,
    });
    expect(platform(db, 'host_escape')).toBe('host_escape');
    expect(platform(db, 'Host_Error')).toBe('Host_Error');
    expect(platform(db, 'get_instance', 'Host_Registry')).toBe('Host_Registry::get_instance');
    expect(platform(db, 'nothing_declares_this')).toBeNull();
    expect(report.platform).toBe(5);
    expect(leaves(db, 'boot').map((l) => [l.dst, l.kind])).toEqual([
      ['platform:host:Host_Error', 'class'],
      ['platform:host:Host_Registry::get_instance', 'method'],
      ['platform:host:host_escape', 'function'],
      ['platform:host:host_url', 'function'],
    ]);
    // Unresolved still: a leaf is not a symbol, and nothing counts it as resolved.
    expect(
      db.db.query<{ c: number }, []>(`SELECT count(*) c FROM refs WHERE resolved_symbol IS NOT NULL`).get()!
        .c,
    ).toBe(0);
  });

  test("the repository's own declaration of a platform name wins", async () => {
    const { db } = await build({
      'plugin.php': `<?php host_hook( 'init', 'boot' ); function boot() { return host_escape( 'x' ); }`,
      'compat.php': `<?php function host_escape( $s ) { return $s; }`,
    });
    const ref = db.db
      .query<{ resolved_symbol: string | null; meta: string }, []>(
        `SELECT resolved_symbol, meta FROM refs WHERE name = 'host_escape'`,
      )
      .get()!;
    expect(ref.resolved_symbol).not.toBeNull();
    expect(JSON.parse(ref.meta).platform).toBeUndefined();
    expect(leaves(db, 'boot')).toEqual([]);
  });

  test('a repository that never references a marker is not code for that platform', async () => {
    // A PHP application calling a helper that happens to share a platform name.
    const { db } = await build({ 'app.php': `<?php function run() { return host_escape( 'x' ); }` });
    expect(platform(db, 'host_escape')).toBeNull();
    expect(leaves(db, 'run')).toEqual([]);
  });

  test('a marker from another namespace is not evidence of the platform', async () => {
    const imported = await build({
      'app.php': `<?php
namespace App;
use function Vendor\\host_hook;
host_hook( 'init', 'x' );
function run() { return host_escape( 'x' ); }`,
    });
    expect(platform(imported.db, 'host_escape')).toBeNull();
    const qualified = await build({
      'app.php': `<?php
namespace App;
Vendor\\host_hook( 'init', 'x' );
function run() { return host_escape( 'x' ); }`,
    });
    expect(platform(qualified.db, 'host_escape')).toBeNull();
  });

  test('an index of the platform itself leaves the catalog off', async () => {
    const { db } = await build({
      'core/a.php': `<?php function host_hook( $n, $f ) {} function host_escape( $s ) { return $s; }`,
      'core/b.php': `<?php function boot() { host_hook( 'init', 'x' ); return host_get( 'y' ); }`,
    });
    // Half the catalog's functions are declared here: host_get is just missing.
    expect(platform(db, 'host_get')).toBeNull();
    expect(leaves(db, 'boot')).toEqual([]);
  });

  test('a namespace-qualified name is not the platform, a fully-qualified global one is', async () => {
    const { db } = await build({
      'src/Thing.php': `<?php
namespace Acme;
host_hook( 'init', 'boot' );
class Thing {
  public function go() { $a = \\host_get( 'a' ); $b = Sub\\host_url( 'b' ); return host_escape( 'c' ); }
  public function host_get() {}
}
class Other { public function host_get() {} }`,
    });
    expect(platform(db, 'host_escape')).toBe('host_escape');
    expect(platform(db, 'host_url')).toBeNull();
    // Not a candidate guess between the two local methods of that name.
    const ref = db.db
      .query<{ resolved_symbol: string | null; p: string | null }, []>(
        `SELECT resolved_symbol, json_extract(meta, '$.platform.qname') p FROM refs WHERE name = 'host_get'`,
      )
      .get()!;
    expect(ref.resolved_symbol).toBeNull();
    expect(ref.p).toBe('host_get');
  });

  test("an imported name means its target: aliases match, another namespace's function does not", async () => {
    const { db } = await build({
      'src/boot.php': `<?php
namespace Acme;
use function host_hook as on;
use function host_escape as esc;
use function Vendor\\host_url;
use Host_Error as Failure;
on( 'init', 'Acme\\boot' );
function boot() { $e = new Failure( 'x' ); return esc( host_url( 'y' ) ); }`,
    });
    expect(platform(db, 'esc')).toBe('host_escape');
    expect(platform(db, 'Failure')).toBe('Host_Error');
    expect(platform(db, 'host_url')).toBeNull();
    expect(leaves(db, 'Acme\\boot').map((l) => l.dst)).toEqual([
      'platform:host:Host_Error',
      'platform:host:host_escape',
    ]);
  });

  test('a static call on an imported platform class is the platform, aliased or not', async () => {
    const { db } = await build({
      'src/blocks.php': `<?php
namespace Acme;
use Host_Registry;
use Host_Widget as Widget;
host_hook( 'init', 'Acme\\boot' );
function boot() { $a = Host_Registry::get_instance(); return Widget::make(); }`,
    });
    expect(platform(db, 'get_instance', 'Host_Registry')).toBe('Host_Registry::get_instance');
    expect(platform(db, 'make', 'Widget')).toBe('Host_Widget::make');
  });

  test('an imported alias is refused a candidate guess between local methods of that name', async () => {
    const { db } = await build({
      'src/view.php': `<?php
namespace Acme;
use function host_escape as esc;
host_hook( 'init', 'Acme\\View::boot' );
class View { public static function boot() { return esc( 'x' ); } public function esc( $s ) { return $s; } }
class Other { public function esc( $s ) { return $s; } }`,
    });
    const ref = db.db
      .query<{ resolved_symbol: string | null; p: string | null }, []>(
        `SELECT resolved_symbol, json_extract(meta, '$.platform.qname') p FROM refs WHERE name = 'esc' AND role = 'call'`,
      )
      .get()!;
    expect(ref.resolved_symbol).toBeNull();
    expect(ref.p).toBe('host_escape');
  });

  test('an import never rewrites a qualified name', async () => {
    const { db } = await build({
      'src/q.php': `<?php
namespace Acme;
use function host_escape as esc;
host_hook( 'init', 'Acme\\q' );
function q() { return Vendor\\esc( 'x' ) . \\esc( 'y' ); }`,
    });
    const rows = db.db
      .query<{ p: string | null }, []>(
        `SELECT json_extract(meta, '$.platform.qname') p FROM refs WHERE name = 'esc' ORDER BY col`,
      )
      .all();
    expect(rows.map((row) => row.p)).toEqual([null, null]);
  });

  test('a scoped resolve revisits every file when the catalog starts to apply', async () => {
    const { db, update } = await build({ 'lib.php': `<?php function boot() { return host_escape( 'x' ); }` });
    expect(platform(db, 'host_escape')).toBeNull();
    const report = await update({ 'plugin.php': `<?php host_hook( 'init', 'boot' );` });
    expect(report.paths).toEqual(['lib.php', 'plugin.php']);
    expect(platform(db, 'host_escape')).toBe('host_escape');
    expect(leaves(db, 'boot').map((l) => l.dst)).toEqual(['platform:host:host_escape']);

    // And once a declaration arrives, the reference resolves to it instead.
    await update({ 'compat.php': `<?php function host_escape( $s ) { return $s; }` });
    expect(platform(db, 'host_escape')).toBeNull();
    expect(leaves(db, 'boot')).toEqual([]);
  });

  test('a resolve without catalogs clears the marks a previous one left', async () => {
    const { db } = await build({
      'plugin.php': `<?php host_hook( 'init', 'boot' ); function boot() { return host_escape( 'x' ); }`,
    });
    expect(platform(db, 'host_escape')).toBe('host_escape');
    resolve({ db, platforms: [] });
    expect(platform(db, 'host_escape')).toBeNull();
    expect(leaves(db, 'boot')).toEqual([]);
  });

  test('a method guessed by name stays inside its plugin, or in one the plugin mentions', async () => {
    const plugins: PlatformDeclarations = { ...host, packageDirs: ['plugins'] };
    const files = {
      'plugins/shop/shop.php': `<?php host_hook( 'init', 'shop' ); function shop() {} class Shop_Error { public function reason() {} }`,
      'plugins/forms/send.php': `<?php function send( $sent ) { return $sent->reason(); }`,
    };
    const { db, update } = await build(files, [plugins]);
    const target = () =>
      db.db
        .query<{ t: string | null }, []>(
          `SELECT s.qname t FROM refs r LEFT JOIN symbols s ON s.id = r.resolved_symbol AND r.confidence >= 0.5 WHERE r.name = 'reason'`,
        )
        .get()!.t;
    expect(target()).toBeNull();

    // Another file of the plugin starts using the shop, then stops.
    await update({ 'plugins/forms/pay.php': `<?php function pay() { return shop(); }` });
    expect(target()).toBe('Shop_Error::reason');
    await update({ 'plugins/forms/pay.php': `<?php function pay() {}` });
    expect(target()).toBeNull();

    // A global the shop fills links the two without either naming the other's class.
    await update({
      'plugins/forms/send.php': `<?php function send() { global $sent; return $sent->reason(); }`,
    });
    expect(target()).toBeNull();
    await update({ 'plugins/shop/start.php': `<?php $sent = make_error();` });
    expect(target()).toBe('Shop_Error::reason');
  });
});
