import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';

import { runWordPressFacts } from './facts.ts';
import { runHookPass } from './hooks.ts';

const open: { db: GraphDb; root: string }[] = [];
afterEach(() => {
  for (const { db, root } of open.splice(0)) { db.close(); rmSync(root, { recursive: true, force: true }); }
});

/** `function edge kind name` for every entity a PHP file's functions use. */
async function uses(source: string): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), 'sgr-wp-names-'));
  writeFileSync(join(root, 'acme.php'), `<?php\n${source}`);
  const db = GraphDb.open({ path: ':memory:', root });
  open.push({ db, root });
  await index({ root, db, registry: buildRegistry() });
  resolve({ db });
  runWordPressFacts(db, root);
  runHookPass(db);
  return (db.db.prepare(`SELECT s.name || ' ' || substr(e.type, instr(e.type, ':') + 1) || ' ' || en.kind || ' ' || en.name AS use FROM edges e JOIN symbols s ON s.id = e.src JOIN entities en ON en.id = e.dst
    ORDER BY use`).all() as { use: string }[]).map((row) => row.use);
}

describe('WooCommerce object meta', () => {
  test('orders, products and items, by name, type or where they come from', async () => {
    expect(await uses(`
const NOTE = '_acme_note';
class Acme_Order extends WC_Order { public function gift() { return $this->get_meta( '_acme_gift' ); } }
function save( $order ) { $order->update_meta_data( NOTE, 'x' ); $order->delete_meta_data( '_acme_old' ); }
function show( $order ) { return $order->get_meta( '_acme_note' ); }
function typed( WC_Product $thing ) { return $thing->get_meta( '_acme_size' ); }
function fetched( $id ) { $found = wc_get_product( $id ); return $found->get_meta( '_acme_size' ) . wc_get_order( 1 )->get_meta( '_acme_note' ); }`))
      .toEqual(['fetched reads meta _acme_note', 'fetched reads meta _acme_size', 'gift reads meta _acme_gift', 'save writes meta _acme_note', 'save writes meta _acme_old',
        'show reads meta _acme_note', 'typed reads meta _acme_size']);
  });

  test('get_meta on an unrelated class does not count', async () => {
    expect(await uses(`
class Acme_Report { public function get_meta( $key ) {} public function update_meta_data( $key ) {} public function own() { return $this->get_meta( '_acme_own' ); } }
function typed( Acme_Report $order ) { $order->update_meta_data( '_acme_x' ); return $order->get_meta( '_acme_x' ); }
function unknown( $request ) { return $request->get_meta( '_acme_x' ); }`)).toEqual([]);
  });
});

describe('data functions', () => {
  test('user, term, comment and generic meta, and network, site and user options', async () => {
    expect(await uses(`
function meta( $id ) { delete_user_meta( $id, 'a' ); add_term_meta( $id, 'b', 1 ); delete_comment_meta( $id, 'c' ); get_metadata( 'post', $id, 'd', true ); update_metadata( 'user', $id, 'e', 1 ); }
function options( $id ) { delete_site_option( 'f' ); get_network_option( null, 'g' ); update_blog_option( 2, 'h', 1 ); delete_site_transient( 'i' ); get_user_option( 'j' ); update_user_option( $id, 'k', 1 ); }`))
      .toEqual(['meta reads meta d', 'meta writes meta a', 'meta writes meta b', 'meta writes meta c', 'meta writes meta e',
        'options reads meta j', 'options reads option g', 'options writes meta k', 'options writes option f', 'options writes option h', 'options writes transient i']);
  });

  test('registered meta, post statuses and abilities, with their callbacks', async () => {
    const found = await uses(`
class Acme {
  public function setup() {
    register_post_meta( 'post', 'acme_note', array( 'sanitize_callback' => array( $this, 'clean' ), 'auth_callback' => array( $this, 'allowed' ) ) );
    register_post_status( 'acme_done', array() );
    wp_register_ability( 'acme/export', array( 'execute_callback' => array( $this, 'export' ), 'permission_callback' => array( $this, 'allowed' ) ) );
  }
  public function clean() {} public function allowed() {} public function export() {}
}`);
    expect(found).toEqual(['setup registers ability acme/export', 'setup registers meta acme_note', 'setup registers post_status acme_done']);
    const { db } = open.at(-1)!;
    expect((db.db.prepare("SELECT en.name || ' > ' || s.name AS link FROM edges e JOIN entities en ON en.id = e.src JOIN symbols s ON s.id = e.dst WHERE e.type = 'wp:dispatches' ORDER BY link").all() as { link: string }[]).map((row) => row.link))
      .toEqual(['acme/export > allowed', 'acme/export > export', 'acme_note > allowed', 'acme_note > clean']);
  });

  test('cancelled events and safe remote requests', async () => {
    expect(await uses(`
function stop() { if ( wp_next_scheduled( 'acme_sync' ) ) { wp_clear_scheduled_hook( 'acme_sync' ); } as_unschedule_all_actions( 'acme_batch' ); }
function call() { wp_safe_remote_get( 'https://api.example.com/v1' ); vip_safe_wp_remote_get( 'https://cdn.example.com/x' ); }`))
      .toEqual(['call calls_api api_host api.example.com', 'call calls_api api_host cdn.example.com', 'stop checks action acme_sync', 'stop unschedules action acme_batch', 'stop unschedules action acme_sync']);
  });
});

describe('names partly built in code', () => {
  test('concatenation, interpolation, sprintf and a local variable make one pattern', async () => {
    expect(await uses(`
function a( $id ) { update_option( 'acme_report_' . $id, 1 ); }
function b( $id ) { return get_option( "acme_report_{$id}" ); }
function c( $id ) { return get_option( sprintf( 'acme_report_%d', $id ) ); }
function d( $id ) { $key = 'acme_report_' . $id; return get_option( $key ); }
function e( $id ) { return get_post_meta( $id, "acme_{$id}_note", true ); }
function g( $order, $id ) { $order->update_meta_data( "_acme_{$id}", 1 ); }
function f() { $key = 'acme_' . 'plain'; return get_transient( $key ); }`))
      .toEqual(['a writes option acme_report_*', 'b reads option acme_report_*', 'c reads option acme_report_*', 'd reads option acme_report_*', 'e reads meta acme_*_note', 'f reads transient acme_plain', 'g writes meta _acme_*']);
    const { db } = open.at(-1)!;
    expect((db.db.prepare("SELECT DISTINCT e.confidence FROM edges e JOIN entities en ON en.id = e.dst WHERE en.kind = 'option'").all() as { confidence: number }[]).map((row) => row.confidence)).toEqual([0.7]);
  });

  test('a name with nothing fixed in it is left out', async () => {
    expect(await uses(`
function a( $key ) { return get_option( $key ); }
function b( $a, $b ) { return get_option( $a . '_' . $b ); }
function c( $x ) { if ( $x ) { $key = 'acme_a'; } else { $key = 'acme_b_' . $x; } return get_option( $key ); }
function d( $x ) { return get_option( $this->name( 'acme_thing' ) ); }`)).toEqual([]);
  });
});
