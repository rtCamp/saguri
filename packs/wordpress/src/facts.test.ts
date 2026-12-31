import { test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';

import { runWordPressFacts } from './facts.ts';

/** `function edge kind name` for everything the functions in a PHP file use. */
async function uses(source: string): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), 'sgr-wp-facts-'));
  writeFileSync(join(root, 'acme.php'), `<?php\n${source}`);
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    await index({ root, db, registry: buildRegistry() });
    resolve({ db });
    runWordPressFacts(db, root);
    return (
      db.db
        .prepare(
          `SELECT s.name || ' ' || substr(e.type, 11) || ' ' || en.kind || ' ' || en.name AS use FROM edges e JOIN symbols s ON s.id = e.src JOIN entities en ON en.id = e.dst
      WHERE e.type LIKE 'wordpress:%' ORDER BY use`,
        )
        .all() as { use: string }[]
    ).map((row) => row.use);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('each function reads or writes the tables its SQL names', async () => {
  expect(
    await uses(`
function core() { global $wpdb; return $wpdb->get_col( "SELECT ID FROM {$wpdb->posts} p JOIN $wpdb->postmeta m ON m.post_id = p.ID" ); }
function joined() { global $wpdb; return $wpdb->get_var( 'SELECT COUNT(*) FROM ' . $wpdb->prefix . 'acme_log' ); }
function variable() { global $wpdb; $table = $wpdb->prefix . 'acme_log'; return $wpdb->query( "SELECT id FROM {$table} WHERE id = 1" ); }
function literal() { global $wpdb; return $wpdb->query( 'SELECT id FROM wp_acme_log' ); }
function prepared( $id ) { global $wpdb; $wpdb->query( $wpdb->prepare( "DELETE FROM {$wpdb->prefix}acme_log WHERE id = %d", $id ) ); }
function filtered( $where ) { global $wpdb; $wpdb->query( $wpdb->prepare( 'DELETE FROM ' . $wpdb->prefix . 'acme_log' . $where['where'], $where['values'] ) ); }
function placeholder( $id ) { global $wpdb; $wpdb->query( $wpdb->prepare( "DELETE FROM %i WHERE name LIKE '%%a' AND id = %d AND log IN ( SELECT id FROM %i )", $wpdb->prefix . 'acme_log', $id, $wpdb->posts ) ); }
function placeholder_result() { global $wpdb; return $wpdb->get_row( $wpdb->prepare( 'SELECT * FROM %i', self::table_name() ), 'ARRAY_A' ); }
function placeholder_list( $id ) { global $wpdb; $wpdb->query( $wpdb->prepare( 'SELECT %i FROM %i AS log WHERE id = %d', [ 'id', $wpdb->posts, $id ] ) ); }
function status( $id ) { global $wpdb; return $wpdb->get_row( $wpdb->prepare( 'SHOW TABLE STATUS WHERE Name = %s', $id ) ); }
function commented() { global $wpdb; return $wpdb->get_col( "SELECT ID\n# from cache\n-- from memory\nFROM {$wpdb->posts}" ); }
function parameter( $name = null ) { fail( 'No row from a name' ); global $wpdb; return $wpdb->get_var( $wpdb->prepare( "SELECT ID FROM $wpdb->posts WHERE post_name = %s", $name ) ); }
function row( $data ) { global $wpdb; $wpdb->insert( "{$wpdb->prefix}acme_log", $data ); }
function copy_rows() { global $wpdb; $wpdb->query( "INSERT INTO acme_new (id) SELECT id FROM acme_old ON DUPLICATE KEY UPDATE id = 1" ); }
function install() { global $wpdb; $table = $wpdb->prefix . 'acme_log'; $sql = "CREATE TABLE $table ( id int );"; dbDelta( $sql ); }
function install_two() { global $wpdb; dbDelta( "CREATE TABLE {$wpdb->prefix}acme_one ( id int ); CREATE TABLE {$wpdb->prefix}acme_two ( id int );" ); }
function install_more() { global $wpdb; $sql = "CREATE TABLE {$wpdb->prefix}acme_one ( id int ); CREATE TABLE {$wpdb->prefix}acme_two ( id int );"; dbDelta( $sql ); }
function ignored() { global $wpdb; $wpdb->query( "UPDATE IGNORE {$wpdb->prefix}acme_log SET open = 0" ); }
function emptied() { global $wpdb; $wpdb->query( "TRUNCATE {$wpdb->prefix}acme_log" ); }
function noted() { global $wpdb; return $wpdb->get_results( '/* all */ SELECT ID FROM wp_posts' ); }
function columns() { global $wpdb; return $wpdb->get_results( 'SHOW COLUMNS FROM wp_posts' ); }
function called() { global $wpdb; $table = static::table_name( $wpdb ); return $wpdb->get_results( "SELECT * FROM {$table}" ); }
function created() { global $wpdb; $model = new Model(); return $wpdb->get_results( "SELECT * FROM {$model->table}" ); }
function escaped( $name ) { global $wpdb; $table = esc_sql( $name ); return $wpdb->query( "DROP TABLE IF EXISTS \`{$table}\`" ); }
function inline() { global $wpdb; return $wpdb->get_results( 'SELECT * FROM ' . self::table_name() . ' WHERE id = 1' ); }
function unknown( $table ) { global $wpdb; return $wpdb->get_results( "SELECT * FROM $table" ); }
function site( $id ) { global $wpdb; $prefix = $wpdb->get_blog_prefix( $id ); $wpdb->query( "DELETE FROM {$prefix}acme_log" ); $wpdb->query( "DELETE FROM {$wpdb->get_blog_prefix( $id )}acme_one" ); }
function recent() { global $wpdb; return $wpdb->get_results( "WITH recent AS ( SELECT ID FROM {$wpdb->posts} ) SELECT * FROM recent" ); }
function half( $id ) { global $wpdb; return $wpdb->get_results( "SELECT * FROM {$wpdb->prefix}acme_{$id}" ); }`),
  ).toEqual([
    'columns reads table posts',
    'commented reads table posts',
    'copy_rows reads table acme_old',
    'copy_rows writes table acme_new',
    'core reads table postmeta',
    'core reads table posts',
    'emptied writes table acme_log',
    'filtered writes table acme_log',
    'ignored writes table acme_log',
    'install writes table acme_log',
    'install_more writes table acme_one',
    'install_more writes table acme_two',
    'install_two writes table acme_one',
    'install_two writes table acme_two',
    'joined reads table acme_log',
    'literal reads table acme_log',
    'noted reads table posts',
    'parameter reads table posts',
    'placeholder reads table posts',
    'placeholder writes table acme_log',
    'prepared writes table acme_log',
    'recent reads table posts',
    'row writes table acme_log',
    'site writes table acme_log',
    'site writes table acme_one',
    'variable reads table acme_log',
  ]);
});

test('less common data functions name the same things as the common ones', async () => {
  expect(
    await uses(`
function reset( $id ) { delete_user_meta( $id, 'acme_theme' ); delete_term_meta( $id, 'acme_color' ); add_comment_meta( $id, 'acme_flag', 1 ); update_user_option( $id, 'acme_view', 1 ); }
function network() { get_network_option( null, 'acme_key' ); delete_site_option( 'acme_key' ); delete_site_transient( 'acme_cache' ); }
function setup() { register_post_meta( 'post', 'acme_note', array() ); register_post_status( 'acme_done', array() ); wp_register_ability( 'acme/export', array() ); }
function own( $plugin ) { $plugin->delete_user_meta( 1, 'not_meta' ); $plugin->get_option( 'not_option' ); $plugin->wp_safe_remote_get( 'https://not.example.com' ); }
function send( $url ) { header( 'Location: ' . $url ); header( "X-Acme: {$url}" ); header( $url ); }
function role( $role ) { $role->add_cap( 'acme_edit' ); }
function stop() { wp_clear_scheduled_hook( 'acme_sync' ); wp_safe_remote_get( 'https://api.example.com/v1' ); }`),
  ).toEqual([
    'network reads option acme_key',
    'network writes option acme_key',
    'network writes transient acme_cache',
    'reset writes meta acme_color',
    'reset writes meta acme_flag',
    'reset writes meta acme_theme',
    'reset writes meta acme_view',
    'role writes capability acme_edit',
    'send writes header Location',
    'send writes header X-Acme',
    'setup registers ability acme/export',
    'setup registers meta acme_note',
    'setup registers post_status acme_done',
    'stop calls_api api_host api.example.com',
    'stop unschedules action acme_sync',
  ]);
});

test('a stored name that is partly built in code is a pattern, unless too little of it is written', async () => {
  expect(
    await uses(`
function store( $id ) { update_option( 'acme_report_' . $id, 1 ); }
function read( $id ) { return get_option( "acme_report_{$id}" ); }
function note( $id ) { return get_post_meta( $id, "acme_{$id}_note", true ); }
function unknown( $a, $b ) { return get_option( $a . '_' . $b ); }
function variable( $key ) { return get_option( $key ); }`),
  ).toEqual([
    'note reads meta acme_*_note',
    'read reads option acme_report_*',
    'store writes option acme_report_*',
  ]);
});

test("a plugin's own method counts when it checks a capability or passes the name on to WordPress", async () => {
  expect(
    await uses(`
class Acme_Utils {
  public static function get_option( $name, $key = '' ) { $value = \\get_option( $name ); return $value[ $key ]; }
  public static function get_transient( $name ) { return \\get_transient( md5( $name ) ); }
}
class Acme_Settings { public static function get_option( $key ) { $all = get_option( 'acme_settings' ); return $all[ $key ]; } }
function passed() { return Acme_Utils::get_option( 'acme_color' ); }
function changed() { return Acme_Utils::get_transient( 'cache' ); }
function own() { return Acme_Settings::get_option( 'size' ); }
function unknown( $plugin ) { return $plugin->get_option( 'width' ); }
function checked() { return Acme_Caps::current_user_can( 'acme_manage' ); }
function helper( $helper ) { return $helper->current_user_can( 'acme_edit' ); }`),
  ).toEqual([
    'checked checks capability acme_manage',
    'get_option reads option acme_settings',
    'helper checks capability acme_edit',
    'passed reads option acme_color',
  ]);
});

test('a template is a file WordPress would look for, not any file named like one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-templates-'));
  const files = {
    'themes/acme/style.css': '/* Theme Name: Acme */',
    'themes/acme/single-book.php': '<?php',
    'themes/acme/patterns/page-home.php': '<?php',
    'plugins/shop/templates/archive-item.php': '<?php',
    'plugins/shop/src/author-helper.php': '<?php',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    await index({ root, db, registry: buildRegistry() });
    runWordPressFacts(db, root);
    expect(
      db.db
        .prepare("SELECT name FROM entities WHERE kind = 'template' ORDER BY name")
        .all()
        .map((row) => (row as { name: string }).name),
    ).toEqual(['archive-item.php', 'single-book.php']);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
