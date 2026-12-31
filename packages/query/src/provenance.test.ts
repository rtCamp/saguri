import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index, provenanceClassifier } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';

import { callers, lookup } from './index.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('provenance rules', () => {
  test('generic packaging conventions, and later rules winning', () => {
    // `wp-includes/blocks` is WordPress's own and `wp-includes/Requests` is a
    // library it ships: same directory, different answer, and only an exception
    // written after the broad rule can express that.
    const classify = provenanceClassifier([
      { pattern: 'wp-includes/**', provenance: 'platform' },
      { pattern: 'wp-includes/Requests/**', provenance: 'third_party' },
    ]);

    expect(classify('inc/class-plugin.php')).toBe('first_party');
    expect(classify('vendor/guzzle/src/Client.php')).toBe('third_party');
    expect(classify('assets/src/libs/d3.js')).toBe('third_party');
    expect(classify('app/node_modules/react/index.js')).toBe('third_party');
    expect(classify('wp-includes/post.php')).toBe('platform');
    expect(classify('wp-includes/Requests/src/Session.php')).toBe('third_party');
  });

  test('a project with no rules is entirely its own', () => {
    const classify = provenanceClassifier();
    expect(classify('src/main.py')).toBe('first_party');
    expect(classify('lib/helper.py')).toBe('first_party');
  });
});

describe('the boundary in an answer', () => {
  test('every caller says whose code it is, and can be filtered to one side', async () => {
    // The question "who calls this" means something different inside your own
    // code than four levels into a vendored library, and an agent that cannot
    // tell them apart reads the wrong file with confidence.
    const root = mkdtempSync(join(tmpdir(), 'sgr-prov-'));
    dirs.push(root);
    const write = (path: string, content: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    };
    write('src/helpers.php', `<?php function esc_thing($x) { return $x; }`);
    write('src/app.php', `<?php function render() { return esc_thing('a'); }`);
    // Under `libs/`, not `vendor/`: `vendor` and `node_modules` are never walked
    // at all, so the rules that matter in practice are the ones for libraries
    // committed *outside* them -- which is where every WordPress plugin puts
    // jQuery and where WordPress core puts SimplePie.
    write('assets/libs/acme/lib.php', `<?php function acme_render() { return esc_thing('b'); }`);

    const db = GraphDb.open({ path: ':memory:', root });
    const registry = buildRegistry();
    await index({ root, db, registry });
    resolve({ db, interop: registry.languageInterop() });

    const id = lookup(db, 'esc_thing')!;
    const all = callers(db, id, {});
    expect(all.items.map((r) => r.provenance).sort()).toEqual(['first_party', 'third_party']);

    // Nothing is dropped by default: a boundary is a lens, not a silent filter.
    const own = callers(db, id, { provenance: ['first_party'] });
    expect(own.items.map((r) => r.qname)).toEqual(['render']);
    expect(own.total).toBe(1);
  });
});

test('brief prefers client evidence while lexical search and exact dependency names remain available', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sgr-brief-owner-'));
  dirs.push(root);
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'assets/libs'), { recursive: true });
  writeFileSync(
    join(root, 'src/client.php'),
    `<?php
/** Client integration handles salesforce submission plus custom form validation and project logic. */
function client_send() {}
`,
  );
  writeFileSync(
    join(root, 'assets/libs/bundled.php'),
    `<?php
/** Salesforce submission. */
function salesforce_submission() {}
`,
  );
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    await index({ root, db, registry: buildRegistry() });
    const { reindexSearch, search, contextPack } = await import('./index.ts');
    reindexSearch(db);
    const lexical = search(db, 'salesforce submission', 1).items[0]!;
    expect(lexical.qname).toBe('salesforce_submission');
    expect(lexical.provenance).toBe('third_party');
    const brief = contextPack(db, 'salesforce submission', { limit: 1 });
    expect(brief.symbols[0]!.qname).toBe('client_send');
    expect(brief.symbols[0]!.provenance).toBe('first_party');
    const exact = contextPack(db, 'salesforce_submission', { limit: 1 });
    expect(exact.symbols[0]!.qname).toBe('salesforce_submission');
    expect(exact.symbols[0]!.provenance).toBe('third_party');
  } finally {
    db.close();
  }
});

test('brief ranks the classes and helpers a prose question names above keyword-dense neighbours and tests', async () => {
  // Mirrors theme-elementary: `sgr brief "How are theme features enabled or
  // disabled from settings"` ranked BrowserSync and HMR helpers, whose docs repeat
  // "enabled"/"disabled", ahead of FeaturesSettingsPage and Util::is_feature_enabled.
  const root = mkdtempSync(join(tmpdir(), 'sgr-brief-rank-'));
  dirs.push(root);
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  write(
    'inc/Core/Assets.php',
    `<?php
namespace Acme\\Theme\\Elementary\\Core;
/** Class Assets: registers theme scripts, styles and the BrowserSync helper. */
class Assets {
  /** Whether BrowserSync is disabled via DISABLE_BS in the theme environment settings file. */
  private function is_browser_sync_disabled(): bool { return false; }
  /** Whether Tailwind is enabled for this theme. */
  private function is_tailwind_enabled(): bool { return true; }
  /** Whether HMR (BrowserSync live reload) is enabled or disabled from theme env settings. */
  private function is_hmr_enabled(): bool { return true; }
  /** Enqueue the BrowserSync client when it is enabled and not disabled. */
  public function enqueue_browser_sync(): void { if ($this->is_hmr_enabled() && ! $this->is_browser_sync_disabled()) {} }
}
`,
  );
  write(
    'inc/Helpers/Util.php',
    `<?php
namespace Acme\\Theme\\Elementary\\Helpers;
class Util {
  /** Whether a theme feature flag is enabled. */
  public static function is_feature_enabled(string $slug): bool { return true; }
}
`,
  );
  write(
    'inc/Modules/Settings/FeaturesSettingsPage.php',
    `<?php
namespace Acme\\Theme\\Elementary\\Modules\\Settings;
/** Class FeaturesSettingsPage */
final class FeaturesSettingsPage { public function render(): void {} }
`,
  );
  write(
    'tests/php/inc/Modules/Settings/FeaturesSettingsPageTest.php',
    `<?php
/** Class FeaturesSettingsPageTest */
class FeaturesSettingsPageTest {
  /** The theme features settings page lists every feature, enabled or disabled, from settings. */
  public function test_theme_features_enabled_or_disabled_from_settings(): void {}
}
`,
  );
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    await index({ root, db, registry: buildRegistry() });
    const { reindexSearch, contextPack } = await import('./index.ts');
    reindexSearch(db);
    const brief = contextPack(db, 'How are theme features enabled or disabled from settings');
    const matched = brief.symbols
      .filter((symbol) => symbol.why === 'matched the query')
      .map((symbol) => symbol.name);
    expect(new Set(matched.slice(0, 2))).toEqual(new Set(['FeaturesSettingsPage', 'is_feature_enabled']));
    // The test that repeats every query word is still reachable, just never ahead of the code it tests.
    const firstTest = brief.symbols.findIndex((symbol) => symbol.provenance === 'test');
    const lastOwn = Math.max(
      ...brief.symbols
        .filter((symbol) => symbol.why === 'matched the query' && symbol.provenance === 'first_party')
        .map((symbol) => brief.symbols.indexOf(symbol)),
    );
    if (firstTest !== -1) expect(firstTest).toBeGreaterThan(lastOwn);
    expect(
      brief.symbols
        .filter((symbol) => symbol.why === 'matched the query')
        .some((symbol) => symbol.provenance !== 'first_party' && symbol.provenance !== 'test'),
    ).toBe(false);
  } finally {
    db.close();
  }
});
