import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { GraphDb } from '@saguri/core';
import { Facts, literal, type Call, type Literal } from '../../support/src/facts.ts';
import {
  classesOf,
  lateBoundStrings,
  localAssignment,
  localString,
  loopRowsOf,
  methodReturnsString,
  nearestMethod,
} from '../../support/src/php-source.ts';
import { scriptString } from '../../support/src/script-strings.ts';
import { runWordPressInventory } from './inventory.ts';
import { runFrontendFacts, runAssetAliases } from './frontend.ts';
import { resolveCallback, type CallbackTarget } from './callbacks.ts';

const RULES: Record<string, [string, number, string]> = {
  get_option: ['option', 0, 'reads'],
  get_site_option: ['option', 0, 'reads'],
  add_option: ['option', 0, 'writes'],
  update_option: ['option', 0, 'writes'],
  delete_option: ['option', 0, 'writes'],
  update_site_option: ['option', 0, 'writes'],
  add_site_option: ['option', 0, 'writes'],
  delete_site_option: ['option', 0, 'writes'],
  get_network_option: ['option', 1, 'reads'],
  add_network_option: ['option', 1, 'writes'],
  update_network_option: ['option', 1, 'writes'],
  delete_network_option: ['option', 1, 'writes'],
  get_user_option: ['meta', 0, 'reads'],
  update_user_option: ['meta', 1, 'writes'],
  delete_user_option: ['meta', 1, 'writes'],
  get_theme_mod: ['theme_mod', 0, 'reads'],
  set_theme_mod: ['theme_mod', 0, 'writes'],
  remove_theme_mod: ['theme_mod', 0, 'writes'],
  get_transient: ['transient', 0, 'reads'],
  set_transient: ['transient', 0, 'writes'],
  delete_transient: ['transient', 0, 'writes'],
  get_site_transient: ['transient', 0, 'reads'],
  set_site_transient: ['transient', 0, 'writes'],
  delete_site_transient: ['transient', 0, 'writes'],
  get_post_meta: ['meta', 1, 'reads'],
  update_post_meta: ['meta', 1, 'writes'],
  add_post_meta: ['meta', 1, 'writes'],
  delete_post_meta: ['meta', 1, 'writes'],
  get_user_meta: ['meta', 1, 'reads'],
  update_user_meta: ['meta', 1, 'writes'],
  get_term_meta: ['meta', 1, 'reads'],
  update_term_meta: ['meta', 1, 'writes'],
  get_comment_meta: ['meta', 1, 'reads'],
  update_comment_meta: ['meta', 1, 'writes'],
  add_user_meta: ['meta', 1, 'writes'],
  delete_user_meta: ['meta', 1, 'writes'],
  add_term_meta: ['meta', 1, 'writes'],
  delete_term_meta: ['meta', 1, 'writes'],
  add_comment_meta: ['meta', 1, 'writes'],
  delete_comment_meta: ['meta', 1, 'writes'],
  register_meta: ['meta', 1, 'registers'],
  register_post_meta: ['meta', 1, 'registers'],
  register_term_meta: ['meta', 1, 'registers'],
  wp_clear_scheduled_hook: ['action', 0, 'unschedules'],
  wp_unschedule_hook: ['action', 0, 'unschedules'],
  wp_unschedule_event: ['action', 1, 'unschedules'],
  register_post_status: ['post_status', 0, 'registers'],
  wp_register_ability: ['ability', 0, 'registers'],
  current_user_can: ['capability', 0, 'checks'],
  user_can: ['capability', 1, 'checks'],
  add_cap: ['capability', 0, 'writes'],
  remove_cap: ['capability', 0, 'writes'],
  wp_register_script: ['script', 0, 'registers'],
  wp_enqueue_script: ['script', 0, 'enqueues'],
  wp_register_style: ['style', 0, 'registers'],
  wp_enqueue_style: ['style', 0, 'enqueues'],
  add_command: ['cli_command', 0, 'registers'],
  registerBlockType: ['block', 0, 'registers'],
  serialize_block: ['api', -1, 'calls_api'],
};
/**
 * The names in RULES that also count as methods. The rest are functions, so
 * `$plugin->get_option()` is not WordPress's. A plugin's own
 * `current_user_can()` still names a WordPress capability.
 */
const METHODS = ['add_cap', 'remove_cap', 'add_command', 'registerBlockType', 'current_user_can'];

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

/**
 * Functions given a callback that WordPress runs later: the kind of thing
 * registered, the argument naming it, and the arguments holding a callback. A
 * lifecycle hook has no name, so it takes the name of its callback.
 */
const CALLBACKS: Record<string, [string, number, number[]]> = {
  add_settings_section: ['settings_section', 0, [2]],
  add_settings_field: ['setting', 0, [2]],
  register_setting: ['setting', 1, [2]],
  add_meta_box: ['meta_box', 0, [2]],
  wp_add_dashboard_widget: ['dashboard_widget', 0, [2, 3]],
  register_activation_hook: ['lifecycle', 1, [1]],
  register_deactivation_hook: ['lifecycle', 1, [1]],
  register_uninstall_hook: ['lifecycle', 1, [1]],
};
function objectArg(arg: Literal | undefined): Record<string, unknown> {
  if (arg?.properties)
    return Object.fromEntries(
      Object.entries(arg.properties).map(([key, value]) => [key, literal(value) ?? value.value]),
    );
  if (arg?.kind === 'object')
    return Object.fromEntries(
      Object.entries(arg.value as Record<string, Literal>).map(([key, value]) => [
        key,
        literal(value) ?? value.value,
      ]),
    );
  if (arg?.kind !== 'expr' || typeof arg.value !== 'string') return {};
  const out: Record<string, unknown> = {};
  for (const match of arg.value.matchAll(/['"]?(\w+)['"]?\s*(?:=>|:)\s*(['"])(.*?)\2/g))
    out[match[1]!] = match[3];
  return out;
}
/**
 * A callback argument in the shape the hook resolver reads. A callback nested
 * in an options array is stored element by element (`[{expr $this}, {string
 * get_items}]`); a top-level one is already `['$this', 'get_items']`.
 */
function callable(arg: Literal | undefined): Literal | undefined {
  if (arg?.kind !== 'array' || !Array.isArray(arg.value) || arg.value.length !== 2) return arg;
  const parts = arg.value.map((part: unknown) =>
    typeof part === 'string'
      ? part
      : (part as Literal)?.kind === 'string' || (part as Literal)?.kind === 'expr'
        ? String((part as Literal & { class?: string }).class ?? (part as Literal).value)
        : null,
  );
  return parts.every((part) => part !== null) ? { kind: 'array', value: parts } : arg;
}

/**
 * Resolves a callback the way hook callbacks resolve -- `[$this, 'method']`
 * against the class the call is written in, `'Class::method'`, a function
 * name, or a closure -- and falls back to a plain name lookup.
 */
function resolveTarget(arg: Literal | undefined, call: Call, facts: Facts): CallbackTarget | null {
  const shaped = callable(arg);
  if (!shaped) return null;
  const site = facts.db.db
    .prepare(
      'SELECT f.id AS file_id, s.qname AS owner_qname FROM files f LEFT JOIN symbols s ON s.id = ? WHERE f.path = ?',
    )
    .get(call.owner, call.path) as { file_id: number; owner_qname: string | null } | undefined;
  // Below 0.5 the resolver is guessing between same-named functions: not
  // enough to mark one of them as an entry point.
  const hit = site ? resolveCallback(shaped as never, { ...site, owner: call.owner }, facts.db.db) : null;
  if (hit && hit.confidence >= 0.5) return hit;
  // `array( $handler, 'callback' )` on a local object: the class it was built from.
  const value = (shaped as Literal).value;
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    /^\$\w+$/.test(String(value[0])) &&
    value[0] !== '$this'
  ) {
    const classes = classesOf(facts.db.db, facts.db.info.root, call.owner, {
      kind: 'expr',
      value: String(value[0]),
    });
    const targets = [
      ...new Set(
        classes
          .map((cls) => nearestMethod(facts.db.db, cls, String(value[1])))
          .filter((id): id is string => !!id),
      ),
    ];
    if (targets.length === 1) return { id: targets[0]!, confidence: 0.85 };
  }
  const loose = facts.callback(shaped, call);
  return loose ? { id: loose, confidence: 1 } : null;
}

function callbackFromObject(
  arg: Literal | undefined,
  key: string,
  call: Call,
  facts: Facts,
): CallbackTarget | null {
  const nested = arg?.properties?.[key] ?? (arg?.kind === 'object' ? arg.value?.[key] : undefined);
  if (nested) return resolveTarget(nested, call, facts);
  const value = objectArg(arg)[key];
  if (typeof value === 'string') {
    const id = facts.lookup(value, call.path);
    return id ? { id, confidence: 1 } : null;
  }
  const text = String(arg?.value ?? '');
  const match = text.match(new RegExp(`['"]?${key}['"]?\\s*(?:=>|:)\\s*([A-Za-z_][\\w:]*)`));
  const id = match ? facts.lookup(match[1]!, call.path) : null;
  return id ? { id, confidence: 1 } : null;
}

/**
 * A route's namespace or path. A literal (or a folded constant, property or
 * concatenation) is exact; a concatenation with pieces that cannot be read is
 * a pattern, `*` standing for each unknown piece.
 */
function routePart(
  arg: Literal | undefined,
  local?: (variable: string) => string | null,
): { text: string; pattern: boolean; confidence: number } | null {
  const exact = literal(arg);
  if (exact !== null) return { text: exact, pattern: false, confidence: arg!.confidence ?? 1 };
  // `$namespace = 'acme/v' . $version;` assigned once in the same method.
  const variable =
    arg?.kind === 'expr' && typeof arg.value === 'string' && /^\$\w+$/.test(arg.value) && local
      ? local(arg.value)
      : null;
  if (variable) return { text: variable, pattern: false, confidence: 0.95 };
  // Anything else written there (a variable, an unfolded constant, a call)
  // is one unknown piece.
  const pieces = Array.isArray(arg?.concat)
    ? arg.concat.map((part) => literal(part) ?? '*')
    : arg?.kind === 'pattern'
      ? ((arg as { segments?: string[]; prefix?: string }).segments ?? [
          String((arg as { prefix?: string }).prefix ?? ''),
          '*',
        ])
      : arg
        ? ['*']
        : null;
  const text = pieces?.join('').replace(/\*+/g, '*');
  return text ? { text, pattern: true, confidence: 1 } : null;
}

/** Stored data, whose names often end with an ID. */
const STORED = ['option', 'theme_mod', 'transient', 'meta'];

/** `'acme_report_' . $id` as `acme_report_*`. Null for a full name, or when too little is written to tell names apart. */
function partialName(arg: Literal | undefined): string | null {
  const part = routePart(arg);
  return part?.pattern && /[a-z0-9]{3}/i.test(part.text) ? part.text : null;
}

/**
 * The option sets of a route: one array of options, or a list of them (one
 * per method), as `register_rest_route` accepts both.
 */
function routeOptions(arg: Literal | undefined): Literal[] {
  if (arg?.properties && Object.keys(arg.properties).some((key) => key !== 'schema' && key !== 'args'))
    return [arg];
  const items = (arg as { items?: Literal[] } | undefined)?.items;
  return Array.isArray(items) ? items.filter((item) => item?.kind === 'array') : arg ? [arg] : [];
}

const REST_METHODS: Record<string, string[]> = {
  READABLE: ['GET'],
  CREATABLE: ['POST'],
  EDITABLE: ['POST', 'PUT', 'PATCH'],
  DELETABLE: ['DELETE'],
  ALLMETHODS: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
};
/** The HTTP methods a route option set or a request names: GET when it names none, null when they cannot be read. */
function httpMethods(arg: Literal | undefined): string[] | null {
  if (!arg) return ['GET'];
  if (arg.kind === 'array' && Array.isArray(arg.value)) {
    const each = arg.value.map(httpMethods);
    return each.includes(null) ? null : (each.flat() as string[]);
  }
  return (
    literal(arg)
      ?.toUpperCase()
      .split(/[\s,]+/) ??
    REST_METHODS[/\bWP_REST_Server::(\w+)$/.exec(String(arg.value))?.[1] ?? ''] ??
    null
  );
}

/**
 * `foreach ( $this->routes() as $route ) register_rest_route( 'acme/v1', $route['route'], $route['args'] )`:
 * one call per row of the returned list, or the call as written when it is not in such a loop.
 */
function routeCalls(call: Call, root: string, facts: Facts): Call[] {
  const variable = /^(\$\w+)\[/.exec(String(call.args[1]?.value))?.[1];
  const rows = variable ? loopRowsOf(facts.db.db, root, call.owner, variable) : [];
  if (!rows.length) return [call];
  return rows.map((row) => ({
    ...call,
    args: call.args.map((arg) => {
      const [, from, key] = /^(\$\w+)\[\s*['"](\w+)['"]\s*\]$/.exec(String(arg.value)) ?? [];
      return from === variable ? (row.properties?.[key!] ?? arg) : arg;
    }),
  }));
}

/** The method a request's options object names; null when a spread or a variable may name it. */
function requestMethods(options: Literal | undefined): string[] | null {
  if (!options) return ['GET'];
  if (options.kind !== 'object' || Object.keys(options.value).some((key) => key.startsWith('...')))
    return null;
  return httpMethods(options.value.method);
}

/** `$wpdb` methods that take a table name; the others take SQL. */
const TABLE_WRITERS = ['insert', 'replace', 'update', 'delete'];

/**
 * PHP code that builds SQL or a table name, as one text: strings joined, with
 * `$wpdb->posts` and local variables filled in. The site's prefix is left out,
 * so a table has one name however it is written. Anything else, such as a
 * method call, reads as `?`.
 */
function sqlText(code: string, owner: string, root: string, facts: Facts, depth = 0): string {
  const fill = (_: string, variable: string, property?: string): string => {
    if (property) return variable !== '$wpdb' ? '?' : /^(?:base_)?prefix$/.test(property) ? '' : property;
    const value = depth < 4 ? localAssignment(facts.db.db, root, owner, variable) : null;
    return value === null ? '?' : sqlText(value, owner, root, facts, depth + 1);
  };
  // A double-quoted string, a single-quoted one, a variable, a joining dot, or anything else.
  // `$wpdb->get_blog_prefix( $id )` is a prefix; any other method's result is unknown.
  return code
    .replace(/\{\$wpdb->get_blog_prefix\([^()]*\)\}/g, '')
    .replace(/\$wpdb->get_blog_prefix\([^()]*\)/g, "''")
    .replace(
      /"((?:[^"\\]|\\.)*)"?|'((?:[^'\\]|\\.)*)'?|(\$\w+)(?:->(\w+)\b(?!\())?|([\s.]+)|[^\s.]/gs,
      (whole, double, single, variable, property, join) =>
        double?.replace(/\{?(\$\w+)(?:->(\w+))?\}?/g, fill) ??
        single ??
        (variable ? fill(whole, variable, property) : join ? '' : '?'),
    );
}

/**
 * The tables a statement names: the ones it changes are written, any other is
 * read. Unknown code after a name is the next clause, unless the name ends in
 * `_` and so goes on: `'FROM items' . $where` names `items`, `'FROM acme_' . $name` nothing.
 */
function sqlTables(sql: string): { name: string; edge: string }[] {
  const deletes = /^delete$/i.test(/\b(?:SELECT|INSERT|REPLACE|UPDATE|DELETE)\b/i.exec(sql)?.[0] ?? '');
  const tables = [
    ...sql
      .replace(/^\s*(?:#|--\s).*/gm, '')
      .matchAll(
        /(?:\b(FROM|JOIN|INTO|TRUNCATE|TABLE(?:\s+IF(?:\s+NOT)?\s+EXISTS)?)|^\s*UPDATE(?:\s+(?:LOW_PRIORITY|IGNORE))*)\s+`?(?!(?:IF|TABLE|LOW_PRIORITY|IGNORE|STATUS|DUAL)\b)(\w+)`?(?![\w.]|(?<=_)\?)/gi,
      ),
  ];
  // `WITH recent AS ( SELECT ... )` names a result, not a table.
  return tables
    .filter(([, , name]) => !new RegExp(`\\b${name}\\s+AS\\s*\\(`, 'i').test(sql))
    .map(([, before = '', name], index) => ({
      name: name!,
      edge: /^(?:FROM|JOIN)$/i.test(before) && !(index === 0 && deletes) ? 'reads' : 'writes',
    }));
}

/** A route with regex groups (`/acme/v1/items/(?P<id>\d+)`), each group one path segment. */
function routeGroups(path: string): RegExp | null {
  if (!path.includes('(')) return null;
  const parts = path.split(/\(\?P<\w+>[^)]*\)|\([^)]*\)/);
  return new RegExp(
    '^' + parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+') + '$',
  );
}

/** `/acme/v1/items/(?P<id>\d+)` or a `*` pattern route, as a matcher for request paths. */
function routeMatcher(route: { path: string; pattern: boolean }): RegExp | null {
  if (!route.pattern) return null;
  return new RegExp(
    '^' +
      route.path
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*') +
      '$',
  );
}
/**
 * `WP_CLI::add_command( 'tool', 'Tool_Command' )` with a class: WP-CLI makes
 * each public method a subcommand, `wp tool list-providers` for
 * `list_providers()` or the name its `@subcommand` tag gives. One entity per
 * subcommand, dispatching to its method.
 */
function classSubcommands(
  facts: Facts,
  command: string,
  classId: string,
  site: { path: string; line: number },
): void {
  const raw = facts.db.db;
  const cls = raw.prepare("SELECT qname FROM symbols WHERE id = ? AND kind = 'class'").get(classId) as
    | { qname: string }
    | undefined;
  if (!cls) return;
  const methods = raw
    .prepare(
      `SELECT id, name, doc, meta FROM symbols WHERE kind = 'method' AND substr(qname, 1, ?) = ? AND instr(substr(qname, ?), '::') = 0 ORDER BY line_start`,
    )
    .all(cls.qname.length + 2, `${cls.qname}::`, cls.qname.length + 3) as {
    id: string;
    name: string;
    doc: string | null;
    meta: string;
  }[];
  for (const method of methods) {
    // WP-CLI's rule: public, non-static, not a magic `__` method (its CommandFactory).
    if (
      method.name.startsWith('__') ||
      /"visibility":"(?:private|protected)"/.test(method.meta) ||
      /"static":true/.test(method.meta)
    )
      continue;
    const tagged = /@subcommand\s+([\w-]+)/.exec(method.doc ?? '')?.[1];
    const sub = tagged ?? method.name.replace(/_/g, '-');
    const node = facts.entity('cli_command', `${command} ${sub}`, method.id, site);
    facts.edge(node, method.id, 'dispatches', 0.9);
    facts.entry(method.id, 'cli_command');
  }
}

/** Functions that schedule an action hook to run later, by the argument holding the hook name. */
const SCHEDULERS: Record<string, number> = {
  wp_schedule_event: 2,
  wp_schedule_single_event: 1,
  as_schedule_single_action: 1,
  as_schedule_recurring_action: 2,
  as_schedule_cron_action: 2,
  as_enqueue_async_action: 0,
};

/** Functions that send an HTTP request to the URL in their first argument. */
const REMOTE = [
  'wp_remote_get',
  'wp_remote_post',
  'wp_remote_request',
  'wp_safe_remote_get',
  'wp_safe_remote_post',
  'wp_safe_remote_request',
];

/** Admin menu pages: the argument positions of the page slug and the render callback. */
const ADMIN_PAGES: Record<string, { slug: number; callback: number }> = {
  add_menu_page: { slug: 3, callback: 4 },
  add_submenu_page: { slug: 4, callback: 5 },
  ...Object.fromEntries(
    [
      'add_options_page',
      'add_management_page',
      'add_theme_page',
      'add_plugins_page',
      'add_users_page',
      'add_dashboard_page',
      'add_posts_page',
      'add_pages_page',
      'add_media_page',
      'add_links_page',
      'add_comments_page',
    ].map((name) => [name, { slug: 3, callback: 4 }]),
  ),
};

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

/** `WP_CLI` and `\WP_CLI` are the same class. */
const isWpCli = (receiver: string | null) => receiver?.replace(/^\\/, '') === 'WP_CLI';

/**
 * `WP_CLI::add_command( "prefix {$name}", $command['callback'] )` over a table
 * the registrar builds from a class list:
 * `$carry[ $class::get_name() ] = [ 'callback' => [ $class, 'run' ] ]` for
 * each `X::class` its file lists. Each listed class whose name method returns
 * a literal gives one command, handled by its own callback method. Read from
 * the registrar's source rather than followed through the data flow, so the
 * edges are at 0.6 and the entity is marked `inferred`.
 */
function listedCommands(call: Call, facts: Facts, root: string): void {
  const segments = (call.args[0] as { kind?: string; segments?: string[] } | undefined)?.segments;
  if (call.args[0]?.kind !== 'pattern' || !segments || segments.length !== 2 || segments[1] !== '*') return;
  const callback = /^\$\w+\[\s*['"](\w+)['"]\s*\]$/.exec(String(call.args[1]?.value ?? ''));
  if (!callback) return;
  const raw = facts.db.db;
  const owner = raw.prepare('SELECT qname, name FROM symbols WHERE id = ?').get(call.owner) as
    | { qname: string; name: string }
    | undefined;
  if (!owner?.qname.endsWith(`::${owner.name}`)) return;
  const ownerClass = owner.qname.slice(0, -owner.name.length - 2);
  const namespace = ownerClass.includes('\\') ? ownerClass.slice(0, ownerClass.lastIndexOf('\\')) : '';
  let source: string;
  try {
    source = readFileSync(join(root, call.path), 'utf8');
  } catch {
    return;
  }
  // `[ $class::get_name() ] = [` names the variable and the name method.
  const keyed = /\[\s*\$(\w+)::(\w+)\(\s*\)\s*\]\s*=\s*(?:\[|array\s*\()/.exec(source);
  if (!keyed) return;
  const variable = keyed[1]!,
    nameMethod = keyed[2]!;
  // `'callback' => [ $class, 'run' ]` names the handler method.
  const handler = new RegExp(
    `['"]${callback[1]}['"]\\s*=>\\s*(?:\\[|array\\s*\\()\\s*\\$${variable}\\s*,\\s*['"](\\w+)['"]`,
  ).exec(source);
  if (!handler) return;
  const findClass = raw.prepare("SELECT qname FROM symbols WHERE name = ? AND kind = 'class'");
  for (const match of source.matchAll(/([A-Za-z_\\][\w\\]*)::class\b/g)) {
    const written = match[1]!.replace(/^\\/, '');
    const candidates = findClass.all(written.split('\\').pop()!) as { qname: string }[];
    const listed =
      candidates.find((c) => c.qname === written || c.qname === `${namespace}\\${written}`) ??
      (candidates.length === 1 && candidates[0]!.qname.endsWith(written) ? candidates[0] : undefined);
    if (!listed) continue;
    const nameId = nearestMethod(raw, listed.qname, nameMethod);
    const suffix = nameId ? methodReturnsString(raw, root, nameId) : null;
    const target = nearestMethod(raw, listed.qname, handler[1]!);
    if (suffix === null || !target) continue;
    const node = facts.entity('cli_command', `${segments[0]}${suffix}`, call.owner, {
      path: call.path,
      line: call.line,
      inferred: true,
    });
    facts.edge(call.owner, node, 'registers', 0.6, { path: call.path, line: call.line });
    facts.edge(node, target, 'dispatches', 0.6, { inferred: true });
    facts.entry(target, 'cli_command');
  }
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

export function runWordPressFacts(db: GraphDb, root: string = db.info.root) {
  const facts = new Facts(db, 'wordpress');
  const names = [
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
  const routes: {
    path: string;
    callback: string;
    pattern: boolean;
    confidence: number;
    methods: string[] | null;
  }[] = [];
  const requests: { path: string; owner: string; methods: string[] | null }[] = [];
  for (const call of facts
    .calls(names)
    .flatMap((found) => (found.name === 'register_rest_route' ? routeCalls(found, root, facts) : [found]))) {
    const site = { path: call.path, line: call.line };
    // `$wp_customize->add_setting( 'name', [ 'type' => 'theme_mod', 'sanitize_callback' => ... ] )`:
    // a Customizer setting, stored as a theme mod unless its type says option.
    if (call.name === 'add_setting' && /customiz|manager/i.test(call.receiver ?? '')) {
      const name = literal(call.args[0]);
      if (name) {
        const kind = objectArg(call.args[1]).type === 'option' ? 'option' : 'theme_mod';
        const node = facts.entity(kind, name, call.owner, { ...site, customizer: true });
        facts.edge(call.owner, node, 'registers', 1, site);
        for (const key of ['sanitize_callback', 'sanitize_js_callback', 'validate_callback']) {
          const target = callbackFromObject(call.args[1], key, call, facts);
          if (target) facts.edge(node, target.id, 'dispatches', target.confidence, { ...site, role: key });
        }
      }
      continue;
    }
    const rule = RULES[call.name];
    if (rule && (call.receiver === null || METHODS.includes(call.name) || passesName(call, rule[1], facts))) {
      const [kind, index, edge] = rule;
      const partial = STORED.includes(kind) ? partialName(call.args[index]) : null;
      const name = index === -1 ? 'serialize_block' : (literal(call.args[index]) ?? partial);
      if (name) {
        const node = facts.entity(kind, name, edge === 'registers' ? call.owner : null, site);
        facts.edge(call.owner, node, edge, partial ? 0.7 : 1, site);
        if (kind === 'script' || kind === 'style') {
          const deps = call.args[2];
          for (const dep of deps?.kind === 'array' && Array.isArray(deps.value) ? deps.value : []) {
            if (typeof dep === 'string') facts.edge(node, facts.entity(kind, dep), 'depends_on');
          }
        }
        if (kind === 'cli_command' && isWpCli(call.receiver)) {
          const target = resolveTarget(call.args[1], call, facts);
          if (target) {
            facts.edge(node, target.id, 'dispatches', target.confidence);
            facts.entry(target.id, 'cli_command');
            classSubcommands(facts, name, target.id, site);
          }
        }
      }
    }
    const registered = CALLBACKS[call.name];
    if (registered && call.receiver === null) {
      const [kind, nameAt, callbacksAt] = registered;
      for (const at of callbacksAt) {
        // `register_setting` takes its callback alone or in an options array.
        const target =
          callbackFromObject(call.args[at], 'sanitize_callback', call, facts) ??
          resolveTarget(call.args[at], call, facts);
        if (!target) continue;
        facts.entry(target.id, kind);
        const name =
          literal(call.args[nameAt]) ??
          (kind === 'lifecycle'
            ? (db.db.prepare('SELECT qname FROM symbols WHERE id = ?').get(target.id) as { qname: string })
                .qname
            : null);
        if (!name) continue;
        const node = facts.entity(kind, name, call.owner, site);
        facts.edge(call.owner, node, 'registers', 1, site);
        facts.edge(node, target.id, 'dispatches', target.confidence, site);
      }
    }
    if (call.name === 'add_command' && isWpCli(call.receiver) && !literal(call.args[0]))
      listedCommands(call, facts, root);
    if (ADMIN_PAGES[call.name] && call.receiver === null)
      adminPage(call, ADMIN_PAGES[call.name]!, facts, root);
    if (call.receiver === '$wpdb' || (call.name === 'dbDelta' && call.receiver === null)) {
      const read = (arg: Literal | undefined) =>
        literal(arg) ?? sqlText(String(arg?.raw ?? arg?.value ?? '?'), call.owner, root, facts);
      let text = read(call.args[0]);
      if (call.name === 'prepare') {
        // Each placeholder takes the next argument, and `%i` is the one for a table name.
        let next = 1;
        text = text.replace(/%[%dsfFi]/g, (mark) =>
          mark === '%%' ? mark : mark === '%i' ? read(call.args[next++]) : (next++, mark),
        );
      }
      for (const { name, edge } of TABLE_WRITERS.includes(call.name)
        ? [{ name: text, edge: 'writes' }]
        : sqlTables(text)) {
        if (/^\w+$/.test(name))
          facts.edge(call.owner, facts.entity('table', name.replace(/^wp_/, '')), edge, 0.9, site);
      }
    }
    if (REMOTE.includes(call.name) && call.receiver === null) {
      const headers = call.args[1]?.properties?.headers?.properties;
      for (const name of Object.keys(headers ?? {}))
        facts.edge(call.owner, facts.entity('header', name), 'writes', 1, site);
      const url = literal(call.args[0]);
      if (url) {
        try {
          const host = new URL(url).host;
          facts.edge(call.owner, facts.entity('api_host', host), 'calls_api', 1, site);
        } catch {}
      }
    }
    if (call.name === 'header') {
      // `header( 'Location: ' . $url )` is written up to its colon at least.
      const value =
        literal(call.args[0]) ?? /^["']([\w-]+):/.exec(String(call.args[0]?.raw ?? call.args[0]?.value))?.[1];
      if (value) facts.edge(call.owner, facts.entity('header', value.split(':')[0]!), 'writes', 1, site);
    }
    if (call.name === 'register_rest_route') {
      // One route, one entity: the namespace and path joined, with every
      // callback and permission callback of every option set linked to it.
      const local = (variable: string) => localString(facts.db.db, root, call.owner, variable);
      const namespace = routePart(call.args[0], local),
        route = routePart(call.args[1], local);
      // A pattern needs something literal to match on: `/*/*` names nothing.
      const known = !!namespace && !!route && /[^/*]/.test(namespace.text + route.text);
      if (namespace && route && known) {
        const path = `/${namespace.text.replace(/^\/+|\/+$/g, '')}/${route.text.replace(/^\/+/, '')}`;
        const pattern = namespace.pattern || route.pattern;
        const confidence = Math.min(namespace.confidence, route.confidence) * (pattern ? 0.7 : 1);
        const options = routeOptions(call.args[2]);
        const callbacks: (CallbackTarget & { methods: string[] | null })[] = [],
          permissions: CallbackTarget[] = [];
        const methods = new Set<string>();
        for (const option of options) {
          const answers = httpMethods(option.properties?.methods);
          for (const name of answers ?? []) methods.add(name);
          const callback = callbackFromObject(option, 'callback', call, facts);
          if (callback) callbacks.push({ ...callback, methods: answers });
          const permission = callbackFromObject(option, 'permission_callback', call, facts);
          if (permission) permissions.push(permission);
        }
        const entity = facts.entity('rest_route', path, callbacks[0]?.id ?? null, {
          ...site,
          ...objectArg(call.args[2]),
          namespace: namespace.text,
          route: route.text,
          ...(pattern ? { pattern: true } : {}),
          ...(methods.size ? { methods: [...methods].sort() } : {}),
        });
        facts.edge(call.owner, entity, 'registers', confidence, site);
        for (const callback of callbacks) {
          facts.edge(entity, callback.id, 'dispatches', callback.confidence * confidence);
          facts.entry(callback.id, 'rest_route');
          routes.push({
            path,
            callback: callback.id,
            pattern,
            confidence: Math.min(namespace.confidence, route.confidence),
            methods: callback.methods,
          });
        }
        for (const permission of permissions) {
          facts.edge(entity, permission.id, 'dispatches', permission.confidence * confidence, {
            role: 'permission_callback',
          });
          facts.entry(permission.id, 'rest_route');
        }
      } else facts.notes.push(`${call.path}:${call.line} register_rest_route: route is not statically known`);
    }
    if (call.name === 'apiFetch') {
      const options = call.args[0];
      const path = options?.kind === 'object' ? scriptString(db, options.value.path, call.scope) : null;
      if (path) requests.push({ path, owner: call.owner, methods: requestMethods(options) });
    }
    if (call.name === 'fetch' && call.receiver === null) {
      const path = scriptString(db, call.args[0], call.scope)?.split('/wp-json')[1];
      if (path) requests.push({ path, owner: call.owner, methods: requestMethods(call.args[1]) });
    }
    if (call.name === 'add_shortcode') {
      const target = resolveTarget(call.args[1], call, facts);
      if (target) {
        facts.entry(target.id, 'shortcode');
        const tag = literal(call.args[0]);
        // `add_shortcode( static::get_tag(), ... )` in a base class: one tag per subclass.
        const tags = tag
          ? [{ value: tag, confidence: 1 }]
          : lateBoundStrings(facts.db.db, root, call.owner, call.args[0]);
        if (tags.length)
          for (const { value, confidence } of tags)
            facts.edge(
              facts.entity('shortcode', value, null, site),
              target.id,
              'dispatches',
              target.confidence * confidence,
            );
        else facts.notes.push(`${call.path}:${call.line} add_shortcode: tag is not statically known`);
      }
    }
    if (call.name === 'register_block_type') {
      const target = callbackFromObject(call.args[1], 'render_callback', call, facts);
      const name = literal(call.args[0]);
      if (target) {
        facts.entry(target.id, 'block_render');
        if (name)
          facts.edge(
            facts.entity('block', name, call.owner, site),
            target.id,
            'dispatches',
            target.confidence,
            { ...site, role: 'render_callback' },
          );
      }
      if (!name)
        for (const name of listedBlockDirectories(call, facts, root))
          facts.edge(call.owner, facts.entity('block', name), 'registers', 0.7, site);
    }
    // WP-Cron and Action Scheduler: each schedules an action hook, by the argument holding its name.
    const scheduled = SCHEDULERS[call.name];
    if (scheduled !== undefined && call.receiver === null) {
      const name = literal(call.args[scheduled]);
      if (name) {
        const hook = facts.entity('action', name);
        facts.edge(call.owner, hook, 'schedules', 1, site);
      }
    }
  }
  for (const request of requests)
    for (const route of routes) {
      if (
        request.methods &&
        route.methods &&
        !request.methods.some((method) => route.methods!.includes(method))
      )
        continue;
      const path = request.path.split('?')[0]!;
      const wildcard = path.includes('*');
      // A wildcard part of the request stands for one path segment; a route's
      // `(?P<id>\d+)` group accepts one.
      const probe = wildcard ? path.replace(/\*/g, '0') : path;
      const matcher = routeMatcher(route) ?? routeGroups(route.path);
      if (matcher ? matcher.test(probe) : probe === route.path)
        facts.edge(
          request.owner,
          route.callback,
          'calls_route',
          (route.pattern || wildcard ? 0.6 : 0.95) * route.confidence,
        );
    }
  db.db.run("DELETE FROM aliases WHERE kind='wordpress:build'");
  runFrontendFacts(facts, root);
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
  runAssetAliases(facts, root);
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
