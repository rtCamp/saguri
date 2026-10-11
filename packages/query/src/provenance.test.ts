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
  const root=mkdtempSync(join(tmpdir(),'sgr-brief-owner-'));dirs.push(root);
  mkdirSync(join(root,'src'),{recursive:true});mkdirSync(join(root,'assets/libs'),{recursive:true});
  writeFileSync(join(root,'src/client.php'),`<?php
/** Client integration handles salesforce submission plus custom form validation and project logic. */
function client_send() {}
`);
  writeFileSync(join(root,'assets/libs/bundled.php'),`<?php
/** Salesforce submission. */
function salesforce_submission() {}
`);
  const db=GraphDb.open({path:':memory:',root});
  try {
    await index({root,db,registry:buildRegistry()});
    const {reindexSearch,search,contextPack}=await import('./index.ts');reindexSearch(db);
    const lexical=search(db,'salesforce submission',1).items[0]!;
    expect(lexical.qname).toBe('salesforce_submission');expect(lexical.provenance).toBe('third_party');
    const brief=contextPack(db,'salesforce submission',{limit:1});
    expect(brief.symbols[0]!.qname).toBe('client_send');expect(brief.symbols[0]!.provenance).toBe('first_party');
    const exact=contextPack(db,'salesforce_submission',{limit:1});
    expect(exact.symbols[0]!.qname).toBe('salesforce_submission');expect(exact.symbols[0]!.provenance).toBe('third_party');
  } finally {db.close();}
});
