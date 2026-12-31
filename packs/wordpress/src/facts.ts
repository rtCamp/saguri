import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { GraphDb } from '@saguri/core';
import { Facts, literal, type Call, type Literal } from '../../support/src/facts.ts';
import { lateBoundStrings, localString } from '../../support/src/php-source.ts';
import { callbackFromObject, objectArg, resolveTarget } from './callback-arguments.ts';
import { classSubcommands, isWpCli, listedCommands } from './cli.ts';
import { runAssetAliases } from './asset-aliases.ts';
import { runFrontendFacts } from './frontend.ts';
import { runWordPressInventory } from './inventory.ts';
import { RestRoutes, routeCalls, routePart } from './rest.ts';
import { ADMIN_PAGES, CALLBACKS, METHODS, REMOTE, RULES, SCHEDULERS, STORED } from './rules.ts';
import { readTables, TABLE_WRITERS } from './sql.ts';

const CALLS = [
  ...Object.keys(RULES),
  ...Object.keys(CALLBACKS),
  'add_setting',
  ...Object.keys(ADMIN_PAGES),
  ...REMOTE,
  'register_rest_route',
  'apiFetch',
  'fetch',
  ...Object.keys(SCHEDULERS),
  'add_shortcode',
  'register_block_type',
  'header',
  ...TABLE_WRITERS,
  'get_results',
  'get_row',
  'get_var',
  'get_col',
  'query',
  'prepare',
  'dbDelta',
];

export function runWordPressFacts(db: GraphDb, root: string = db.info.root) {
  const facts = new Facts(db, 'wordpress');
  const rest = new RestRoutes(facts, root);
  for (const found of facts.calls(CALLS))
    for (const call of found.name === 'register_rest_route' ? routeCalls(found, root, facts) : [found]) {
      if (isCustomizerSetting(call)) {
        readCustomizerSetting(call, facts);
        continue;
      }
      readNamedThing(call, facts);
      readCallbacks(call, facts);
      if (call.name === 'add_command' && isWpCli(call.receiver) && !literal(call.args[0]))
        listedCommands(call, facts, root);
      if (ADMIN_PAGES[call.name] && call.receiver === null)
        adminPage(call, ADMIN_PAGES[call.name]!, facts, root);
      readTables(call, facts, root);
      readRemoteRequest(call, facts);
      if (call.name === 'header') readHeader(call, facts);
      rest.read(call);
      if (call.name === 'add_shortcode') readShortcode(call, facts, root);
      if (call.name === 'register_block_type') readBlock(call, facts, root);
      readSchedule(call, facts);
    }
  rest.linkRequests();
  db.db.run("DELETE FROM aliases WHERE kind='wordpress:build'");
  runFrontendFacts(facts, root);
  readBlockManifests(facts, root);
  runAssetAliases(facts, root);
  readThemeFiles(facts, root);
  for (const row of db.db
    .prepare("SELECT DISTINCT b.source_module FROM bindings b WHERE b.source_module LIKE '@wordpress/%'")
    .all() as { source_module: string }[])
    facts.entity('script', `wp-${row.source_module.slice('@wordpress/'.length)}`);
  const inventory = runWordPressInventory(db, root);
  return {
    entities: facts.entities + inventory.entities,
    edges: facts.edges + inventory.edges,
    notes: [...facts.notes, ...inventory.notes],
  };
}

const siteOf = (call: Call) => ({ path: call.path, line: call.line });

const isCustomizerSetting = (call: Call) =>
  call.name === 'add_setting' && /customiz|manager/i.test(call.receiver ?? '');

/**
 * `$wp_customize->add_setting( 'name', [ 'type' => 'theme_mod', 'sanitize_callback' => ... ] )`:
 * a Customizer setting, stored as a theme mod unless its type says option.
 */
function readCustomizerSetting(call: Call, facts: Facts): void {
  const name = literal(call.args[0]);
  if (!name) return;
  const site = siteOf(call);
  const kind = objectArg(call.args[1]).type === 'option' ? 'option' : 'theme_mod';
  const node = facts.entity(kind, name, call.owner, { ...site, customizer: true });
  facts.edge(call.owner, node, 'registers', 1, site);
  for (const key of ['sanitize_callback', 'sanitize_js_callback', 'validate_callback']) {
    const target = callbackFromObject(call.args[1], key, call, facts);
    if (target) facts.edge(node, target.id, 'dispatches', target.confidence, { ...site, role: key });
  }
}

/**
 * Whether a call surely reaches a plugin's method that hands the name to the
 * WordPress function it is called after: `function get_option( $name ) { return \get_option( $name ); }`.
 */
function passesName(call: Call, index: number, facts: Facts): boolean {
  const inner = facts.db.db
    .prepare(
      `SELECT s.signature, w.meta FROM refs r JOIN symbols s ON s.id = r.resolved_symbol JOIN scopes c ON c.symbol_id = s.id
    JOIN refs w ON w.scope_id = c.id AND w.name = r.name AND w.receiver IS NULL WHERE r.id = ? AND r.confidence >= 0.5`,
    )
    .all(call.id) as { signature: string | null; meta: string }[];
  return inner.some(({ signature, meta }) => {
    const parameter = signature?.match(/\$\w+/g)?.[index];
    return !!parameter && JSON.parse(meta).args?.[index]?.value === parameter;
  });
}

/** `'acme_report_' . $id` as `acme_report_*`. Null for a full name, or when too little is written to tell names apart. */
function partialName(arg: Literal | undefined): string | null {
  const part = routePart(arg);
  return part?.pattern && /[a-z0-9]{3}/i.test(part.text) ? part.text : null;
}

/** Calls whose meaning is a name: an option read, a capability checked, a script registered. */
function readNamedThing(call: Call, facts: Facts): void {
  const rule = RULES[call.name];
  if (!rule) return;
  const [kind, index, edge] = rule;
  if (call.receiver !== null && !METHODS.includes(call.name) && !passesName(call, index, facts)) return;
  const partial = STORED.includes(kind) ? partialName(call.args[index]) : null;
  const name = index === -1 ? 'serialize_block' : (literal(call.args[index]) ?? partial);
  if (!name) return;
  const site = siteOf(call);
  const node = facts.entity(kind, name, edge === 'registers' ? call.owner : null, site);
  facts.edge(call.owner, node, edge, partial ? 0.7 : 1, site);
  if (kind === 'script' || kind === 'style') {
    const deps = call.args[2];
    for (const dep of deps?.kind === 'array' && Array.isArray(deps.value) ? deps.value : [])
      if (typeof dep === 'string') facts.edge(node, facts.entity(kind, dep), 'depends_on');
  }
  if (kind !== 'cli_command' || !isWpCli(call.receiver)) return;
  const target = resolveTarget(call.args[1], call, facts);
  if (!target) return;
  facts.edge(node, target.id, 'dispatches', target.confidence);
  facts.entry(target.id, 'cli_command');
  classSubcommands(facts, name, target.id, site);
}

function readCallbacks(call: Call, facts: Facts): void {
  const registered = CALLBACKS[call.name];
  if (!registered || call.receiver !== null) return;
  const site = siteOf(call);
  const [kind, nameAt, callbacksAt] = registered;
  for (const at of callbacksAt) {
    // `register_setting` takes its callback alone or in an options array.
    const target =
      callbackFromObject(call.args[at], 'sanitize_callback', call, facts) ??
      resolveTarget(call.args[at], call, facts);
    if (!target) continue;
    facts.entry(target.id, kind);
    const name = literal(call.args[nameAt]) ?? (kind === 'lifecycle' ? qnameOf(target.id, facts) : null);
    if (!name) continue;
    const node = facts.entity(kind, name, call.owner, site);
    facts.edge(call.owner, node, 'registers', 1, site);
    facts.edge(node, target.id, 'dispatches', target.confidence, site);
  }
}

const qnameOf = (id: string, facts: Facts) =>
  (facts.db.db.prepare('SELECT qname FROM symbols WHERE id = ?').get(id) as { qname: string }).qname;

/**
 * `add_menu_page( ..., 'my-slug', 'render_my_page' )` and its siblings: an
 * admin page entity named by its slug, dispatching to the callback that
 * renders it. A page with no resolvable callback is still recorded.
 */
function adminPage(call: Call, at: { slug: number; callback: number }, facts: Facts, root: string): void {
  const slugArg = call.args[at.slug];
  const slug =
    literal(slugArg) ??
    (slugArg?.kind === 'expr' && typeof slugArg.value === 'string'
      ? localString(facts.db.db, root, call.owner, slugArg.value)
      : null);
  if (!slug) return;
  const page = facts.entity('admin_page', slug, call.owner, { path: call.path, line: call.line });
  facts.edge(call.owner, page, 'registers', 1, { path: call.path, line: call.line });
  const target = resolveTarget(call.args[at.callback], call, facts);
  if (target) {
    facts.edge(page, target.id, 'dispatches', target.confidence, { role: 'render' });
    facts.entry(target.id, 'admin_page');
  }
}

function readRemoteRequest(call: Call, facts: Facts): void {
  if (!REMOTE.includes(call.name) || call.receiver !== null) return;
  const site = siteOf(call);
  const headers = call.args[1]?.properties?.headers?.properties;
  for (const name of Object.keys(headers ?? {}))
    facts.edge(call.owner, facts.entity('header', name), 'writes', 1, site);
  const url = literal(call.args[0]);
  if (url && URL.canParse(url))
    facts.edge(call.owner, facts.entity('api_host', new URL(url).host), 'calls_api', 1, site);
}

function readHeader(call: Call, facts: Facts): void {
  // `header( 'Location: ' . $url )` is written up to its colon at least.
  const value =
    literal(call.args[0]) ?? /^["']([\w-]+):/.exec(String(call.args[0]?.raw ?? call.args[0]?.value))?.[1];
  if (value) facts.edge(call.owner, facts.entity('header', value.split(':')[0]!), 'writes', 1, siteOf(call));
}

function readShortcode(call: Call, facts: Facts, root: string): void {
  const target = resolveTarget(call.args[1], call, facts);
  if (!target) return;
  facts.entry(target.id, 'shortcode');
  const tag = literal(call.args[0]);
  // `add_shortcode( static::get_tag(), ... )` in a base class: one tag per subclass.
  const tags = tag
    ? [{ value: tag, confidence: 1 }]
    : lateBoundStrings(facts.db.db, root, call.owner, call.args[0]);
  if (!tags.length) facts.notes.push(`${call.path}:${call.line} add_shortcode: tag is not statically known`);
  for (const { value, confidence } of tags)
    facts.edge(
      facts.entity('shortcode', value, null, siteOf(call)),
      target.id,
      'dispatches',
      target.confidence * confidence,
    );
}

/**
 * `foreach ( self::STATIC_BLOCKS as $block ) { register_block_type( $dir . $block ) }`:
 * the blocks a loop over a constant list of directory names registers. Each
 * string in the list that names a directory holding a block.json gives that
 * block's name (a `src/` copy preferred over a build copy). Read from the
 * registering method's and class's source, so the edge is at 0.7.
 */
function listedBlockDirectories(call: Call, facts: Facts, root: string): string[] {
  const raw = facts.db.db;
  const owner = raw.prepare('SELECT line_start, line_end FROM symbols WHERE id = ?').get(call.owner) as
    | { line_start: number; line_end: number }
    | undefined;
  let file: string;
  try {
    file = readFileSync(join(root, call.path), 'utf8');
  } catch {
    return [];
  }
  const body = owner
    ? file
        .split('\n')
        .slice(owner.line_start - 1, owner.line_end)
        .join('\n')
    : file;
  const loop = /foreach\s*\(\s*(?:self|static)::(\w+)\s+as\s+\$\w+\s*\)/.exec(body);
  if (!loop) return [];
  const list = new RegExp(
    `const\\s+${loop[1]}\\s*=\\s*(?:\\[|array\\s*\\()([\\s\\S]*?)(?:\\]|\\))\\s*;`,
  ).exec(file);
  if (!list) return [];
  const directories = [...list[1]!.matchAll(/(['"])([\w.-]+)\1/g)].map((m) => m[2]!);
  const manifests = facts.files('*block.json').map((f) => f.path);
  const names: string[] = [];
  for (const directory of directories) {
    const found = manifests
      .filter((path) => path.endsWith(`/${directory}/block.json`))
      .sort((a, b) => Number(!a.startsWith('src/')) - Number(!b.startsWith('src/')))[0];
    if (!found) continue;
    try {
      const name = JSON.parse(readFileSync(join(root, found), 'utf8')).name;
      if (typeof name === 'string') names.push(name);
    } catch {
      /* unreadable manifest */
    }
  }
  return names;
}

function readBlock(call: Call, facts: Facts, root: string): void {
  const site = siteOf(call);
  const target = callbackFromObject(call.args[1], 'render_callback', call, facts);
  const name = literal(call.args[0]);
  if (target) facts.entry(target.id, 'block_render');
  if (target && name)
    facts.edge(facts.entity('block', name, call.owner, site), target.id, 'dispatches', target.confidence, {
      ...site,
      role: 'render_callback',
    });
  if (!name)
    for (const listed of listedBlockDirectories(call, facts, root))
      facts.edge(call.owner, facts.entity('block', listed), 'registers', 0.7, site);
}

/** WP-Cron and Action Scheduler: each schedules an action hook, by the argument holding its name. */
function readSchedule(call: Call, facts: Facts): void {
  const scheduled = SCHEDULERS[call.name];
  if (scheduled === undefined || call.receiver !== null) return;
  const name = literal(call.args[scheduled]);
  if (name) facts.edge(call.owner, facts.entity('action', name), 'schedules', 1, siteOf(call));
}

function readBlockManifests(facts: Facts, root: string): void {
  for (const file of facts.files('*block.json')) {
    try {
      const data = JSON.parse(readFileSync(join(root, file.path), 'utf8'));
      if (typeof data.name !== 'string') continue;
      const node = facts.entity('block', data.name, null, { ...data, path: file.path });
      for (const key of ['editorScript', 'script', 'viewScript', 'viewScriptModule', 'style', 'viewStyle'])
        for (const handle of [data[key]].flat()) {
          if (typeof handle === 'string' && !handle.startsWith('file:'))
            facts.edge(
              node,
              facts.entity(key.toLowerCase().includes('style') ? 'style' : 'script', handle),
              'depends_on',
            );
        }
    } catch (error) {
      facts.notes.push(`${file.path}: ${(error as Error).message}`);
    }
  }
}

function readThemeFiles(facts: Facts, root: string): void {
  for (const file of facts.files('*theme.json')) {
    try {
      facts.entity('theme_config', file.path, null, JSON.parse(readFileSync(join(root, file.path), 'utf8')));
    } catch {
      facts.notes.push(`${file.path}: invalid JSON`);
    }
  }
  // WordPress looks for these in a theme's own folder, beside its style.css, and plugins ship overridable ones in templates/.
  for (const file of facts.files('*.php')) {
    const name = file.path.split('/').at(-1)!;
    const folder = dirname(file.path);
    if (
      (basename(folder) === 'templates' || existsSync(join(root, folder, 'style.css'))) &&
      /^(?:index|single|archive|page|home|front-page|search|404|category|taxonomy|author|date)(?:-[\w-]+)?\.php$/.test(
        name,
      )
    )
      facts.entity('template', name, null, { path: file.path, condition: 'runtime query and active theme' });
  }
}
