import { fileURLToPath } from 'node:url';
import { before, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';

import { FileParser, type ExtractResult } from '@saguri/parse';

const typescript = fileURLToPath(new URL('../../../grammars/tree-sitter-typescript.wasm', import.meta.url));
const javascript = fileURLToPath(new URL('../../../grammars/tree-sitter-javascript.wasm', import.meta.url));
import { extractJsTs } from './extract.ts';

let parser: FileParser;
before(async () => {
  parser = await FileParser.create([
    { id: 'typescript', grammarPath: typescript, extract: extractJsTs },
    { id: 'javascript', grammarPath: javascript, extract: extractJsTs },
  ]);
});

const ts = (source: string): ExtractResult =>
  parser.parse({ path: 'a.ts', source, languageId: 'typescript' }).result;
const js = (source: string): ExtractResult =>
  parser.parse({ path: 'a.js', source, languageId: 'javascript' }).result;

const sym = (r: ExtractResult, qname: string) => r.symbols.find((s) => s.qname === qname);

describe('declarations', () => {
  test('classes, interfaces, methods and fields', () => {
    const r = ts(`
export interface Runner { go(): number; }
export abstract class Base implements Runner {
  static MAX = 10;
  go(): number { return 1; }
}`);
    expect(sym(r, 'Runner')?.kind).toBe('interface');
    expect(sym(r, 'Base')?.kind).toBe('class');
    expect(sym(r, 'Base.go')?.kind).toBe('method');
    expect(sym(r, 'Base.MAX')?.kind).toBe('property');
  });

  test('an arrow function assigned to a const is a named function, not a closure', () => {
    const r = ts(`export const handler = (a: number) => a + 1;`);
    expect(sym(r, 'handler')?.kind).toBe('function');
    expect(r.symbols.filter((s) => s.meta?.anonymous)).toHaveLength(0);
  });

  test('a genuinely anonymous callback is path-qualified so it cannot collide', () => {
    const r = ts(`run(function () { return 1; });`);
    const anon = r.symbols.find((s) => s.meta?.anonymous);
    expect(anon?.qname).toBe('a.ts:{closure#0}');
  });

  test('plain JavaScript parses with the same extractor', () => {
    const r = js(`class Thing { run() {} }\nfunction top() {}`);
    expect(sym(r, 'Thing.run')?.kind).toBe('method');
    expect(sym(r, 'top')?.kind).toBe('function');
  });

  test('a jsdoc block above a declaration is captured', () => {
    const r = ts(`/** Does the thing. */\nexport function go() {}`);
    expect(sym(r, 'go')?.doc).toBe('Does the thing.');
  });

  test('an assigned object literal keeps its cross-file namespace path', () => {
    const r = js(`wp.media.view = { frame: { open: function () {} } };`);
    expect(r.symbols.find((s) => s.name === 'open')?.meta?.namespaceObject).toBe('wp.media.view.frame');
  });
});

describe('imports and bindings', () => {
  test('named, aliased and default imports all bind', () => {
    const r = ts(`
import Thing from './thing';
import { User, Post as Entry } from './models';
`);
    const find = (n: string) => r.bindings.find((b) => b.localName === n);
    expect(find('Thing')?.targetQname).toBe('default');
    expect(find('User')?.targetQname).toBe('User');
    expect(find('Entry')?.targetQname).toBe('Post');
  });

  test('the module specifier is recorded for dependency tracking', () => {
    const r = ts(`import { User } from './models';`);
    expect(r.imports[0]).toMatchObject({ specifier: './models', kind: 'import' });
  });

  test('a typed parameter binds the variable to its type', () => {
    const r = ts(`function f(u: User, n: number, a: any) {}`);
    expect(r.bindings.find((b) => b.localName === 'u')?.targetQname).toBe('User');
    // A primitive names no declaration, and `any` is the absence of a type
    // rather than a type. Both bind the variable as a local with no target: a
    // binding that names a type the index cannot find is read as pointing
    // outside the index, which would take `n.toFixed()` and `a.run()` off the
    // name rungs they need.
    expect(r.bindings.find((b) => b.localName === 'n')?.targetQname).toBeNull();
    expect(r.bindings.find((b) => b.localName === 'a')?.targetQname).toBeNull();
  });

  test('this binds to the enclosing class', () => {
    const r = ts(`class C { go() { this.other(); } other() {} }`);
    expect(r.bindings.find((b) => b.localName === 'this')?.targetQname).toBe('C');
  });
});

describe('references', () => {
  test('calls, method calls and constructors', () => {
    const r = ts(`
function f(repo: Repo) {
  helper();
  repo.find(1);
  const x = new User();
}`);
    const by = (n: string) => r.refs.find((x) => x.name === n);
    expect(by('helper')?.receiver).toBeNull();
    expect(by('find')?.receiver).toBe('repo');
    expect(by('User')?.role).toBe('new');
  });

  test('extends and implements become references', () => {
    const r = ts(`class C extends Base implements Runner {}`);
    expect(r.refs.find((x) => x.role === 'extends')?.name).toBe('Base');
    expect(r.refs.find((x) => x.role === 'implements')?.name).toBe('Runner');
  });

  test('literal call arguments are captured for framework passes', () => {
    const r = ts(`on('ready', 5);`);
    expect(r.refs.find((x) => x.name === 'on')?.meta?.args).toEqual([
      { kind: 'string', value: 'ready' },
      { kind: 'int', value: 5 },
    ]);
  });

  test('a template literal with interpolation is a pattern, never a literal', () => {
    const r = ts('on(`user_${id}`);');
    const args = r.refs.find((x) => x.name === 'on')?.meta?.args as { kind: string }[];
    expect(args[0]?.kind).toBe('pattern');
  });
});

describe('arity', () => {
  test('min is always 0, because a missing argument is undefined and not an error', () => {
    const r = js(`
function two(a, b) {}
function rest(a, ...more) {}
function loose() { return arguments.length; }
`);
    const arity = (name: string) => r.symbols.find((s) => s.name === name)?.meta?.arity;
    expect(arity('two')).toEqual({ min: 0, max: 2 });
    expect(arity('rest')).toEqual({ min: 0, max: null });
    // Reads `arguments`: takes any number however few it declares.
    expect(arity('loose')).toEqual({ min: 0, max: null });
  });

  test('an awaited generic call keeps its arguments', () => {
    const r = ts(
      `async function run() { const x = await call<string>('app.fn'); await api.call<string>('app.other'); }`,
    );
    expect(r.refs.filter((x) => x.name === 'call').map((x) => x.meta?.args)).toEqual([
      [{ kind: 'string', value: 'app.fn' }],
      [{ kind: 'string', value: 'app.other' }],
    ]);
  });

  test('a comment between arguments is not one of them', () => {
    const r = js(`load(\n  // the saved report\n  'report', /* limit */ 5\n);`);
    const call = r.refs.find((x) => x.name === 'load');
    expect(call?.meta?.args).toEqual([
      { kind: 'string', value: 'report' },
      { kind: 'int', value: 5 },
    ]);
    expect(call?.meta?.argc).toBe(2);
  });

  test('a call records its argument count, unless it spreads', () => {
    const r = js(`f(1, 2); g(); h(...xs);`);
    const ref = (name: string) => r.refs.find((x) => x.name === name)?.meta?.argc;
    expect(ref('f')).toBe(2);
    expect(ref('g')).toBe(0);
    expect(ref('h')).toBeUndefined();
  });
});
