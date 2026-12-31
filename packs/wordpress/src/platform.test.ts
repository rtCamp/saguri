import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';
import { callees, lookup, unresolvedBreakdown } from '@saguri/query';

import { wordpressCore } from './platform.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Indexed and resolved the way the engine does it. */
async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-wp-platform-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const registry = buildRegistry();
  const db = GraphDb.open({ path: ':memory:', root });
  await index({ root, db, registry });
  resolve({
    db,
    interop: registry.languageInterop(),
    globals: registry.runtimeGlobals(),
    builtins: registry.languageVocabulary(),
    platforms: registry.platforms(),
  });
  return { db, registry };
}

const marked = (db: GraphDb) =>
  db.db
    .query<{ name: string }, []>(
      `SELECT DISTINCT name FROM refs WHERE json_extract(meta, '$.platform') IS NOT NULL ORDER BY name`,
    )
    .all()
    .map((row) => row.name);

const catalog = JSON.parse(readFileSync(new URL('./core-declarations.json', import.meta.url), 'utf8'));

describe('WordPress core catalog', () => {
  test('records its source, version and licence, and ships the licence text', () => {
    expect(catalog.package).toBe('php-stubs/wordpress-stubs');
    expect(catalog.license).toBe('MIT');
    expect(catalog.source_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(wordpressCore.version).toBe(`php-stubs/wordpress-stubs@${catalog.version}`);
    expect(readFileSync(new URL('../PLATFORM-CATALOG-LICENSE', import.meta.url), 'utf8')).toMatch(
      /^MIT License/,
    );
    const declarations = wordpressCore.declarations();
    for (const name of ['esc_html', 'wp_enqueue_style', 'plugins_url', 'get_option'])
      expect(declarations.get(name)).toBe('function');
    for (const name of ['WP_Error', 'WP_Query', 'WP_Widget']) expect(declarations.get(name)).toBe('class');
    for (const marker of wordpressCore.markers) expect(declarations.get(marker)).toBe('function');
  });

  test('a call on a WordPress global never reaches a class of the repository that shares the method name', async () => {
    for (const type of Object.values(wordpressCore.globals!))
      expect(wordpressCore.declarations().get(type)).toBe('class');
    const { db } = await build({
      'forms.php': `<?php class Forms_Db { public function get_var( $sql ) {} }`,
      // Assigned from a value nothing here can read, as many plugins do.
      'cron.php': `<?php add_action( 'init', 'cron' ); function cron() { global $wpdb; $wpdb = make(); }`,
      'plugin.php': `<?php function total() { global $wpdb; return $wpdb->get_var( 'x' ); } $GLOBALS['wpdb']->get_var( 'y' );`,
    });
    const calls = db.db
      .query<{ target: string | null; type: string | null }, []>(
        `SELECT resolved_symbol target, json_extract(meta, '$.external') type FROM refs WHERE name = 'get_var' AND role = 'call'`,
      )
      .all();
    expect(calls).toEqual([
      { target: null, type: 'wpdb' },
      { target: null, type: 'wpdb' },
    ]);
  });

  test('a repository that says what it puts in a WordPress global is believed', async () => {
    const { db } = await build({
      'db.php': `<?php add_action( 'init', 'x' ); class Fast_Db { public function get_var( $sql ) {} } $wpdb = new Fast_Db();`,
      'plugin.php': `<?php function total() { global $wpdb; return $wpdb->get_var( 'x' ); }`,
    });
    expect(callees(db, lookup(db, 'total')!).items.map((item) => item.qname)).toEqual(['Fast_Db::get_var']);
  });

  test('a plugin indexed without WordPress ends at core leaves, not blind spots', async () => {
    const { db, registry } = await build({
      'my-plugin.php': `<?php
/**
 * Plugin Name: My Plugin
 */
function my_render( $title ) {
  wp_enqueue_style( 'my', plugins_url( 'a.css', __FILE__ ) );
  echo esc_html( my_helper( $title ) );
  return new WP_Error( 'x' );
}
function my_helper( $t ) { return strtoupper( $t ) . undefined_thing(); }
add_action( 'init', 'my_render' );`,
    });
    expect(marked(db)).toEqual(['WP_Error', 'add_action', 'esc_html', 'plugins_url', 'wp_enqueue_style']);
    const breakdown = unresolvedBreakdown(db, registry.vocabularyByLanguage());
    expect(breakdown.platform).toBe(5);
    expect(breakdown.undeclared).toBe(1);
    const names = callees(db, lookup(db, 'my_render')!).items.map(
      (item) => `${item.provenance}:${item.qname}`,
    );
    expect(names).toEqual([
      'first_party:my_helper',
      'platform:WP_Error',
      'platform:esc_html',
      'platform:plugins_url',
      'platform:wp_enqueue_style',
    ]);
  });

  test('an index of WordPress itself resolves core names to its own declarations', async () => {
    // Most of core is enough to say so; small files keep the fixture fast to parse.
    const functions: string[] = catalog.functions.filter(
      (_: string, i: number) => i % 2 === 0 || ['add_action', 'esc_html'].includes(catalog.functions[i]),
    );
    const core = Object.fromEntries(
      Array.from({ length: Math.ceil(functions.length / 100) }, (_, i) => [
        `wp-includes/part-${i}.php`,
        `<?php\n${functions
          .slice(i * 100, i * 100 + 100)
          .map((name) => `function ${name}() {}`)
          .join('\n')}\n`,
      ]),
    );
    const { db } = await build({
      'wp-includes/version.php': `<?php $wp_version = '7.1';`,
      ...core,
      'wp-content/plugins/demo/demo.php': `<?php add_action( 'init', 'demo' ); function demo() { return esc_html( wp_unknown_helper_for_test() ); }`,
    });
    expect(marked(db)).toEqual([]);
    const ref = db.db
      .query<{ resolved: string | null }, []>(
        `SELECT s.qname resolved FROM refs r LEFT JOIN symbols s ON s.id = r.resolved_symbol WHERE r.name = 'esc_html'`,
      )
      .get()!;
    expect(ref.resolved).toBe('esc_html');
  });

  test('PHP code for another framework is not read as WordPress', async () => {
    // `__()` is a WordPress function and a Laravel helper; without a hook call
    // there is nothing saying this code runs on WordPress.
    const { db } = await build({
      'app/Http/Controller.php': `<?php function show() { return __( 'messages.welcome' ) . e( 'x' ); }`,
    });
    expect(marked(db)).toEqual([]);
  });
});
