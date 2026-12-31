import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';
import { dispatchedBy, findEntity, lookup, resolveHook } from '@saguri/query';

import { runHookPass } from './hooks.ts';
import { runWordPressFacts } from './facts.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-wp-late-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  const db = GraphDb.open({ path: ':memory:', root });
  await index({ root, db, registry: buildRegistry() });
  resolve({ db });
  runHookPass(db);
  runWordPressFacts(db, root);
  return db;
}

const BASE = `<?php
abstract class Base_Controller {
	public function register_hooks() { add_action( 'rest_api_init', [ $this, 'register_routes' ] ); }
	public function register_routes() {}
}
abstract class Base_Shortcode {
	abstract public static function get_tag(): string;
	public function register_shortcode() { add_shortcode( static::get_tag(), [ $this, 'callback' ] ); }
	public function callback( $atts ) { return ''; }
}
abstract class Base_Type {
	abstract public static function get_slug(): string;
	public function register() { register_post_type( static::get_slug(), [] ); }
}
`;
const CHILDREN = `<?php
final class Items_Controller extends Base_Controller {
	public function register_routes() {}
}
final class Bio_Shortcode extends Base_Shortcode {
	public static function get_tag(): string { return 'bio'; }
}
final class Book_Type extends Base_Type {
	public static function get_slug(): string {
		return 'book';
	}
}
final class Film_Type extends Base_Type {
	public static function get_slug(): string { return 'film'; }
}
`;

describe('late-bound registrations in base classes', () => {
  test('[ $this, m ] in a base class also dispatches to each subclass override', async () => {
    const db = await build({ 'base.php': BASE, 'children.php': CHILDREN });
    const handlers = resolveHook(db, 'rest_api_init')[0]!.handlers.map((h) => [h.qname, h.confidence]);
    expect(
      handlers.some(
        ([qname, confidence]) => qname === 'Items_Controller::register_routes' && confidence === 0.7,
      ),
    ).toBe(true);
    expect(handlers.some(([qname]) => qname === 'Base_Controller::register_routes')).toBe(true);
    const by = dispatchedBy(db, [lookup(db, 'Items_Controller::register_routes')!]);
    expect(by.map((d) => [d.entity, d.registeredByQname, d.dispatch])).toEqual([
      ['rest_api_init', 'Base_Controller::register_hooks', 'override'],
    ]);
  });

  test('static::get_tag() names one shortcode per subclass returning a literal', async () => {
    const db = await build({ 'base.php': BASE, 'children.php': CHILDREN });
    const shortcodes = findEntity(db, { kind: 'shortcode' }).items;
    expect(shortcodes.map((s) => s.name)).toEqual(['bio']);
    expect(shortcodes[0]!.handlers?.map((h) => h.qname)).toEqual(['Base_Shortcode::callback']);
  });

  test('register_post_type( static::get_slug() ) registers each subclass slug', async () => {
    const db = await build({ 'base.php': BASE, 'children.php': CHILDREN });
    expect(
      findEntity(db, { kind: 'post_type' })
        .items.map((s) => s.name)
        .sort(),
    ).toEqual(['book', 'film']);
  });
});
