import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runWordPressFacts } from './facts.ts';
import { definePack, type ProvenanceRule } from '@saguri/registry';
import type { GraphDb } from '@saguri/core';

import { runHookPass } from './hooks.ts';
import { wordpressCore } from './platform.ts';

/**
 * WordPress semantics.
 *
 * Everything here is data and passes over the graph -- no grammar, no parsing.
 * The PHP pack already stored literal call arguments on every reference, which
 * is what lets this run as a pure graph-to-graph transform.
 */
const provenance: readonly ProvenanceRule[] = [
  { pattern: 'wp-admin/**', provenance: 'platform' },
  { pattern: 'wp-includes/**', provenance: 'platform' },
  { pattern: 'wp-*.php', provenance: 'platform', why: 'wp-load.php, wp-settings.php and friends' },
  { pattern: 'index.php', provenance: 'platform' },
  { pattern: 'xmlrpc.php', provenance: 'platform' },

  // Libraries WordPress ships inside itself.
  { pattern: 'wp-includes/ID3/**', provenance: 'third_party', why: 'getID3' },
  { pattern: 'wp-includes/IXR/**', provenance: 'third_party' },
  { pattern: 'wp-includes/PHPMailer/**', provenance: 'third_party' },
  { pattern: 'wp-includes/Requests/**', provenance: 'third_party' },
  { pattern: 'wp-includes/SimplePie/**', provenance: 'third_party' },
  { pattern: 'wp-includes/Text/**', provenance: 'third_party', why: 'Text_Diff' },
  { pattern: 'wp-includes/sodium_compat/**', provenance: 'third_party' },
  { pattern: 'wp-includes/random_compat/**', provenance: 'third_party' },
  { pattern: 'wp-includes/php-ai-client/**', provenance: 'third_party' },
  { pattern: 'wp-includes/certificates/**', provenance: 'third_party' },
  { pattern: 'wp-includes/js/codemirror/**', provenance: 'third_party' },
  { pattern: 'wp-includes/js/crop/**', provenance: 'third_party' },
  { pattern: 'wp-includes/js/imgareaselect/**', provenance: 'third_party' },
  { pattern: 'wp-includes/js/jcrop/**', provenance: 'third_party' },
  { pattern: 'wp-includes/js/jquery/**', provenance: 'third_party' },
  { pattern: 'wp-includes/js/mediaelement/**', provenance: 'third_party' },
  { pattern: 'wp-includes/js/plupload/**', provenance: 'third_party' },
  { pattern: 'wp-includes/js/swfupload/**', provenance: 'third_party' },
  { pattern: 'wp-includes/js/thickbox/**', provenance: 'third_party' },
  { pattern: 'wp-includes/js/tinymce/**', provenance: 'third_party' },
  { pattern: 'wp-includes/js/zxcvbn*', provenance: 'third_party' },
  { pattern: 'wp-includes/js/backbone*', provenance: 'third_party' },
  { pattern: 'wp-includes/js/underscore*', provenance: 'third_party' },
  { pattern: 'wp-includes/js/clipboard*', provenance: 'third_party' },
  { pattern: 'wp-includes/js/colorpicker*', provenance: 'third_party' },
  { pattern: 'wp-includes/js/hoverIntent*', provenance: 'third_party' },
  { pattern: 'wp-includes/js/json2*', provenance: 'third_party' },
  { pattern: 'wp-includes/js/swfobject*', provenance: 'third_party' },
  { pattern: 'wp-includes/js/tw-sack*', provenance: 'third_party' },
  { pattern: 'wp-includes/js/twemoji*', provenance: 'third_party' },
  {
    pattern: 'wp-includes/blocks/**',
    provenance: 'platform',
    why: "WordPress's own, despite the neighbours",
  },

  { pattern: '**/build/**', provenance: 'generated', why: 'wp-scripts build output aliases source files' },
  { pattern: '**/*.asset.php', provenance: 'generated', why: 'asset dependency manifests are data' },
];

export default definePack({
  id: 'wordpress',
  name: 'WordPress',
  description: 'Hook graph, entity registry, and runtime semantics for WordPress.',

  vocabulary: {
    framework: 'wordpress',
    label: 'WordPress',
    entityKinds: [
      'post_type',
      'taxonomy',
      'rest_route',
      'shortcode',
      'block',
      'cron_event',
      'plugin',
      'theme',
      'admin_page',
      'cli_command',
      'theme_mod',
      'post_status',
      'ability',
    ],
    hookExample: 'save_post',
    guidance:
      'WordPress actions and filters resolve to their handlers by priority, across plugin, theme and core boundaries.',
  },

  /**
   * What is WordPress, what WordPress vendors, and what is yours.
   *
   * Only this pack can know the difference. `wp-includes/blocks` is WordPress's
   * own code and `wp-includes/Requests` is a library it ships; both sit in the
   * same directory. A third of the hard cases in the labelled sample turned out
   * to live in bundled dependencies -- SimplePie, sodium_compat, PHPMailer,
   * php-ai-client -- and an agent asking "who calls this" cannot tell them from
   * first-party code without being told.
   *
   * Broad rules first, exceptions after: later rules win.
   */
  provenance,
  provenanceForRoot: (root) =>
    existsSync(join(root, 'wp-includes', 'version.php'))
      ? provenance.map((rule) => ({
          ...rule,
          provenance: rule.provenance === 'platform' ? 'first_party' : rule.provenance,
        }))
      : provenance,

  /** Core's functions and classes, so a plugin's calls into WordPress end at a leaf. */
  platforms: [wordpressCore],

  edgeKinds: [
    {
      id: 'wp:matches',
      label: 'matches',
      weight: 7,
      control: true,
      color: '#d946ef',
      description: 'Matches a dynamic hook pattern to a concrete hook.',
    },
    ...['calls_route', 'schedules'].map((id) => ({
      id: `wordpress:${id}`,
      label: id,
      weight: 8,
      control: true,
      color: '#d946ef',
      description: id,
      ...(id === 'calls_route' ? { role: 'calls' as const } : { role: 'fires' as const }),
    })),
    ...[
      'belongs_to',
      'reads',
      'writes',
      'checks',
      'enqueues',
      'depends_on',
      'calls_api',
      'registers',
      'dispatches',
      'binds',
      'unschedules',
    ].map((id) => ({
      id: `wordpress:${id}`,
      label: id,
      weight: 4,
      control: id === 'dispatches',
      color: '#0ea5e9',
      description: id,
    })),
    {
      id: 'wp:fires',
      label: 'fires',
      weight: 7,
      control: true,
      color: '#e11d48',
      description: 'Fires an action or filter.',
    },
    {
      id: 'wp:listens',
      label: 'listens',
      weight: 7,
      control: false,
      color: '#f59e0b',
      description: 'Registers a handler for an action or filter.',
    },
    {
      id: 'wp:dispatches',
      label: 'dispatches',
      weight: 8,
      control: true,
      color: '#d946ef',
      description: 'Hook to handler. This is the edge that makes the hook graph traversable.',
    },
    {
      id: 'wp:removes',
      label: 'removes',
      weight: 3,
      control: false,
      color: '#94a3b8',
      description: 'Unregisters a handler.',
    },
    {
      id: 'wp:registers',
      label: 'registers',
      weight: 6,
      control: false,
      color: '#0ea5e9',
      description: 'Registers a framework entity.',
    },
  ],

  symbolKinds: [
    { id: 'action', label: 'action', shape: 'hexagon', description: 'A WordPress action.' },
    { id: 'filter', label: 'filter', shape: 'hexagon', description: 'A WordPress filter.' },
  ],

  fileReaders: [
    {
      id: 'wordpress:config',
      match: ['**/block.json', '**/theme.json', '**/style.css', '**/*.asset.php', '**/*.html', '**/*.htm'],
      inventoryMatch: [
        '*.php',
        '**/plugins/*.php',
        '**/plugins/*/*.php',
        '**/mu-plugins/*.php',
        '**/mu-plugins/*/*.php',
        'style.css',
        '**/themes/*/style.css',
      ],
    },
  ],
  passes: [
    {
      id: 'wordpress:facts',
      run: ((context: { db: GraphDb; root: string }) => runWordPressFacts(context.db, context.root)) as never,
    },
    {
      id: 'wordpress:hooks',
      run: ((context: { db: GraphDb }) => {
        const { entities, edges, notes } = runHookPass(context.db);
        return { entities, edges, notes };
      }) as never,
    },
  ],
});

export { ENTITY_CALLS, HOOK_CALLS } from './hook-calls.ts';
export { runHookPass } from './hooks.ts';
