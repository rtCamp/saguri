import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';

import { sqlTables } from './database.ts';
import { runWordPressFacts } from './facts.ts';

const open: { db: GraphDb; root: string }[] = [];
afterEach(() => {
  for (const { db, root } of open.splice(0)) { db.close(); rmSync(root, { recursive: true, force: true }); }
});

/** `function reads|writes table` for every table a PHP file uses. */
async function tables(source: string): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), 'sgr-wp-tables-'));
  writeFileSync(join(root, 'acme.php'), `<?php\n// Résumé des tâches\n${source}`);
  const db = GraphDb.open({ path: ':memory:', root });
  open.push({ db, root });
  await index({ root, db, registry: buildRegistry() });
  resolve({ db });
  runWordPressFacts(db, root);
  return (db.db.prepare(`SELECT s.name || ' ' || substr(e.type, 11) || ' ' || en.name AS use FROM edges e JOIN symbols s ON s.id = e.src JOIN entities en ON en.id = e.dst
    WHERE en.kind = 'table' ORDER BY use`).all() as { use: string }[]).map((row) => row.use);
}
const read = (sql: string) => sqlTables(sql).map(({ name, type }) => `${type} ${name}`);

describe('tables in SQL', () => {
  test('a statement writes the table it changes and reads the others', () => {
    expect(read('SELECT * FROM wp_a AS a LEFT JOIN `wp_b` b ON a.id = b.id')).toEqual(['reads a', 'reads b']);
    expect(read('INSERT INTO a (id) SELECT id FROM b')).toEqual(['writes a', 'reads b']);
    expect(read('UPDATE a INNER JOIN b ON a.id = b.id SET a.x = 1')).toEqual(['writes a', 'reads b']);
    expect(read('DELETE p FROM a p LEFT JOIN b ON b.id = p.id')).toEqual(['writes a', 'reads b']);
    expect(read('SELECT * FROM a, b x WHERE a.id = x.id')).toEqual(['reads a', 'reads b']);
    expect(read('DROP TABLE IF EXISTS a, b')).toEqual(['writes a', 'writes b']);
    expect(read('TRUNCATE a')).toEqual(['writes a']);
  });

  test('keywords inside values, functions and column definitions name no table', () => {
    expect(read("SELECT * FROM a WHERE note = 'moved from b'")).toEqual(['reads a']);
    expect(read('SELECT EXTRACT(YEAR FROM made) FROM a FOR UPDATE')).toEqual(['reads a']);
    expect(read('INSERT INTO a (id) VALUES (1) ON DUPLICATE KEY UPDATE id = 1')).toEqual(['writes a']);
    expect(read('CREATE TABLE a (made datetime ON UPDATE CURRENT_TIMESTAMP)')).toEqual(['writes a']);
    expect(read('SELECT 1 FROM information_schema.tables')).toEqual([]);
    expect(read('SELECT * FROM * WHERE id = 1')).toEqual([]);
  });
});

describe('$wpdb tables', () => {
  test('core tables, prefixed tables and variables, by what the statement does', async () => {
    expect(await tables(`
function core() { global $wpdb; return $wpdb->get_col( "SELECT ID FROM {$wpdb->posts} JOIN $wpdb->postmeta ON 1" ); }
function prefixed() { global $wpdb; return $wpdb->get_var( 'SELECT COUNT(*) FROM ' . $wpdb->prefix . 'acme_log' ); }
function variable() { global $wpdb; $table = $wpdb->prefix . 'acme_log'; return $wpdb->query( "SELECT id FROM $table" ); }
function built() { global $wpdb; $sql = "DELETE FROM {$wpdb->prefix}acme_log"; $sql .= " WHERE id = 1; "; $wpdb->query( $sql ); }
function row( $data ) { global $wpdb; $wpdb->insert( "{$wpdb->prefix}acme_log", $data ); }
function heredoc() { global $wpdb; return $wpdb->get_results( <<<SQL
SELECT * FROM {$wpdb->prefix}acme_log
SQL
); }`)).toEqual(['built writes acme_log', 'core reads postmeta', 'core reads posts', 'heredoc reads acme_log', 'prefixed reads acme_log', 'row writes acme_log', 'variable reads acme_log']);
  });

  test('prepare() with values and %i, alone or inside another call', async () => {
    expect(await tables(`
function one( $id ) { global $wpdb; return $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$wpdb->prefix}acme_log WHERE id = %d AND note = '%s'", $id, 'from acme_old' ) ); }
function named( $id ) { global $wpdb; $table = $wpdb->prefix . 'acme_log'; $sql = $wpdb->prepare( 'UPDATE %i SET open = 0 WHERE id = %d', $table, $id ); $wpdb->query( $sql ); }`))
      .toEqual(['named writes acme_log', 'one reads acme_log']);
  });

  test('a table kept in a property, constant or method', async () => {
    expect(await tables(`
abstract class Base { protected $table; public function __construct() { global $wpdb; $this->table = $wpdb->prefix . static::NAME; } }
class Store {
  const NAME = 'acme_store';
  private $table = '';
  private $wpdb;
  public function __construct( $wpdb ) { $this->wpdb = $wpdb; $this->table = $wpdb->prefix . self::NAME; }
  public static function name() { global $wpdb; return $wpdb->prefix . 'acme_queue'; }
  public function all() { return $this->wpdb->get_results( "SELECT * FROM {$this->table}" ); }
  public function clear() { $this->wpdb->query( 'DELETE FROM ' . self::name() ); }
}
function outside() { global $wpdb; return $wpdb->get_results( 'SELECT * FROM ' . Store::name() ); }`))
      .toEqual(['all reads acme_store', 'clear writes acme_queue', 'outside reads acme_queue']);
  });

  test('tables created with dbDelta() and dropped in a loop', async () => {
    expect(await tables(`
function install() {
  global $wpdb;
  $sql = array();
  $sql[] = "CREATE TABLE {$wpdb->prefix}acme_a ( id int );";
  $sql[] = "CREATE TABLE {$wpdb->prefix}acme_b ( id int );";
  dbDelta( $sql );
}
function schema() { global $wpdb; return "CREATE TABLE {$wpdb->prefix}acme_c ( id int )"; }
function upgrade() { dbDelta( schema() ); }
function uninstall() { global $wpdb; foreach ( array( 'acme_a', 'acme_b' ) as $table ) { $wpdb->query( "DROP TABLE IF EXISTS {$wpdb->prefix}{$table}" ); } }`))
      .toEqual(['install writes acme_a', 'install writes acme_b', 'uninstall writes acme_a', 'uninstall writes acme_b', 'upgrade writes acme_c']);
  });

  test('a table that cannot be read is left out, and so is another object', async () => {
    expect(await tables(`
function unknown( $table ) { global $wpdb; return $wpdb->get_results( "SELECT * FROM $table" ); }
function half( $id ) { global $wpdb; return $wpdb->get_results( "SELECT * FROM {$wpdb->prefix}acme_{$id}" ); }
function either( $old ) { global $wpdb; if ( $old ) { $t = 'acme_a'; } else { $t = 'acme_b'; } return $wpdb->get_results( "SELECT * FROM $t" ); }
function other( $db ) { return $db->query( 'SELECT * FROM acme_log' ); }`)).toEqual([]);
  });
});
