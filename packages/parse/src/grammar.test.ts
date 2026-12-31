import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRegistry } from '@saguri/registry/packs';
import { FileParser } from './index.ts';

const samples: Record<string, string> = {
  php: '<?php namespace A; use A\\Base as ParentType; class Base {function run(){return 1;}} $f=function($é){return $é;}; $c=new class extends Base {function go(){return parent::run();}}; function go(ParentType $p){return $p->run();}',
  javascript: '/** héllo */ export class A { run(){ return "😀"; } } export function go(a){return a.run();}',
  typescript:
    '/** héllo */ export class A { run():string{return "😀";} } export function go(a:A):string{return a.run();}',
  tsx: 'export function App(){ return <section title="😀"><Card /></section>; } function Card(){return null;}',
  // What the indexer hands over once the pack's prepare() has blanked the template.
  vue: '/** héllo */ export class A { run():string{return "😀";} } export function go(a:A):string{return a.run();}',
  python:
    '"""héllo 😀"""\nclass A:\n    def run(self):\n        return "é"\ndef go(a: A):\n    return a.run()\n',
};
for (const language of buildRegistry()
  .packs()
  .flatMap((pack) => pack.languages ?? []))
  test(`native ${language.id} preserves WASM extraction and coordinates`, async () => {
    const { nativeGrammar: _native, ...legacy } = language;
    const wasm = await FileParser.create([legacy]);
    const native = await FileParser.create([language]);
    const request = {
      path: `unicode.${language.id}`,
      languageId: language.id,
      source: samples[language.id]!,
    };
    try {
      const before = wasm.parse(request),
        after = native.parse(request);
      assert.equal(after.hasErrors, false);
      assert.deepEqual(after.result, before.result);
      // Reuse both parsers and dispose trees through the callback path as well.
      assert.equal(
        native.withTree(request, (node) => node.text),
        request.source,
      );
      assert.deepEqual(native.parse(request).result, before.result);
    } finally {
      native.close();
      wasm.close();
    }
  });

test('native JavaScript recovery retains helpers after raw template syntax', async () => {
  const language = buildRegistry()
    .packs()
    .flatMap((pack) => pack.languages ?? [])
    .find((language) => language.id === 'javascript')!;
  const parser = await FileParser.create([language]);
  const source = `var bind_events = function () {
 {% if enabled %}
 login.set_status({{ message | tojson }}, 'red');
 {% endif %}
};
var verify_token = function (event) { event.preventDefault(); };
var request_otp = function (r) { verify_token(); };
var continue_otp_app = function (setup, qrcode) { request_otp(); };`;
  try {
    const outcome = parser.parse({ path: 'login.js', languageId: 'javascript', source });
    assert.equal(outcome.hasErrors, true);
    const result = outcome.result!;
    for (const name of ['verify_token', 'request_otp', 'continue_otp_app']) {
      const symbol = result.symbols.find((symbol) => symbol.name === name && symbol.kind === 'function');
      assert.ok(symbol, `missing source-declared helper ${name}`);
      const scope = result.scopes.find((scope) => scope.localId === symbol.scopeLocalId);
      assert.equal(scope?.kind, 'file');
    }
  } finally {
    parser.close();
  }
});
