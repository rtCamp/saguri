import { describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';

import { CORE_EDGE_KINDS, Registry, definePack } from './index.ts';

import { buildRegistry } from './packs.ts';

const noop = (() => ({ scopes: [], symbols: [], bindings: [], refs: [], imports: [] })) as never;

const pack = (over: Partial<Parameters<typeof definePack>[0]> = {}) =>
  definePack({ id: 'demo', name: 'Demo', description: 'test pack', ...over });

describe('Registry', () => {
  test('core edge kinds are present by default', () => {
    const r = new Registry();
    expect(r.edgeKind('calls')).not.toBeNull();
    expect(r.edgeKinds().length).toBe(CORE_EDGE_KINDS.length);
  });

  test('a pack can add an edge kind, and it carries a colour and weight', () => {
    const r = new Registry([
      pack({
        edgeKinds: [
          { id: 'demo:fires', label: 'fires', weight: 5, control: true, color: '#fff', description: '' },
        ],
      }),
    ]);
    // The failure mode this guards against: a new edge type getting no colour,
    // no weight, no traversal because those tables were hardcoded elsewhere.
    const kind = r.edgeKind('demo:fires');
    expect(kind?.weight).toBe(5);
    expect(kind?.color).toBe('#fff');
  });

  test('redefining an existing edge kind fails loudly', () => {
    expect(
      () =>
        new Registry([
          pack({
            edgeKinds: [
              { id: 'calls', label: 'x', weight: 1, control: true, color: '#000', description: '' },
            ],
          }),
        ]),
    ).toThrow(/redefines edge kind/);
  });

  test('two packs claiming the same extension fails rather than silently overriding', () => {
    const a = pack({
      id: 'a',
      languages: [{ id: 'php', extensions: ['.php'], grammarPath: '/g/php.wasm', extract: noop }],
    });
    const b = pack({
      id: 'b',
      languages: [{ id: 'php2', extensions: ['.php'], grammarPath: '/g/other.wasm', extract: noop }],
    });
    expect(() => new Registry([a, b])).toThrow(/already claimed/);
  });

  test('duplicate pack ids fail', () => {
    expect(() => new Registry([pack(), pack()])).toThrow(/duplicate pack id/);
  });

  test('resolves a language by file extension, case-insensitively', () => {
    const r = new Registry([
      pack({ languages: [{ id: 'php', extensions: ['.php'], grammarPath: '/g/php.wasm', extract: noop }] }),
    ]);
    expect(r.languageForPath('src/Plugin.PHP')?.id).toBe('php');
    expect(r.languageForPath('README.md')).toBeNull();
    expect(r.languageForPath('Makefile')).toBeNull();
  });

  test('unregistered kinds are rejected at write time', () => {
    const r = new Registry();
    expect(() => r.assertEdgeKind('nope')).toThrow(/unregistered edge kind/);
    expect(() => r.assertEdgeKind('calls')).not.toThrow();
  });

  test('pack ids must be kebab-case', () => {
    expect(() => definePack({ id: 'Bad Id', name: '', description: '' })).toThrow(/kebab-case/);
  });
});

describe('buildRegistry', () => {
  test('builds without throwing (no packs registered yet at M0)', () => {
    const r = buildRegistry();
    expect(r.packs().length).toBeGreaterThan(0);
    expect(r.edgeKinds().length).toBeGreaterThan(0);
  });
});
