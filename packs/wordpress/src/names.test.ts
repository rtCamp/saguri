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
