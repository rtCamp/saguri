import { beforeAll, describe, expect, test } from 'bun:test';

import { FileParser, type ExtractResult } from '@codegraph/parse';

import grammarPath from '../../../grammars/tree-sitter-python.wasm' with { type: 'file' };
import { extractPython } from './extract.ts';

let parser: FileParser;
beforeAll(async () => {
  parser = await FileParser.create([{ id: 'python', grammarPath, extract: extractPython }]);
});

const run = (source: string): ExtractResult =>
  parser.parse({ path: 'a.py', source, languageId: 'python' }).result;

const sym = (r: ExtractResult, qname: string) => r.symbols.find((s) => s.qname === qname);

describe('declarations', () => {
  test('classes, methods and module functions', () => {
    const r = run(`
class Service:
    def run(self):
        pass

def top():
    pass
`);
    expect(sym(r, 'Service')?.kind).toBe('class');
    expect(sym(r, 'Service.run')?.kind).toBe('method');
    expect(sym(r, 'top')?.kind).toBe('function');
  });

  test('a docstring becomes documentation', () => {
    // Python documents with a docstring, not a preceding comment. Prototype keeps a
    // .py-specific reader inside its supposedly language-neutral indexer.
    const r = run(`
def go():
    """Does the thing."""
    return 1
`);
    expect(sym(r, 'go')?.doc).toBe('Does the thing.');
  });

  test('documentation is absent when there is no docstring', () => {
    expect(sym(run(`def go():\n    return 1\n`), 'go')?.doc).toBeUndefined();
  });

  test('a lambda is path-qualified so it cannot collide across files', () => {
    const r = run(`f = lambda a: a + 1`);
    expect(r.symbols.find((s) => s.meta?.anonymous)?.qname).toBe('a.py:{lambda#0}');
  });
});

describe('imports and bindings', () => {
  test('plain, from and aliased imports all bind', () => {
    const r = run(`
import os
from typing import List
from .models import User as U
`);
    const find = (n: string) => r.bindings.find((b) => b.localName === n);
    expect(find('os')?.targetQname).toBe('os');
    expect(find('List')?.targetQname).toBe('List');
    expect(find('U')?.targetQname).toBe('User');
  });

  test('self binds to the enclosing class', () => {
    const r = run(`
class Service:
    def run(self):
        return self.other()
    def other(self):
        pass
`);
    expect(r.bindings.find((b) => b.localName === 'self')?.targetQname).toBe('Service');
  });

  test('an annotated parameter binds to its type', () => {
    const r = run(`
def f(dep: User, n: int):
    pass
`);
    expect(r.bindings.find((b) => b.localName === 'dep')?.targetQname).toBe('User');
    // Lowercase builtins are not classes worth linking.
    expect(r.bindings.find((b) => b.localName === 'n')?.targetQname).toBeNull();
  });

  test('assignment from a constructor teaches the resolver a local type', () => {
    const r = run(`
def f():
    svc = Service()
    return svc.run()
`);
    expect(r.bindings.find((b) => b.localName === 'svc')?.targetQname).toBe('Service');
  });
});

describe('references', () => {
  test('calls and attribute calls record their receiver', () => {
    const r = run(`
def f(dep):
    helper()
    dep.save()
`);
    expect(r.refs.find((x) => x.name === 'helper')?.receiver).toBeNull();
    expect(r.refs.find((x) => x.name === 'save')?.receiver).toBe('dep');
  });

  test('base classes become extends references', () => {
    const r = run(`class Child(Base, Mixin):\n    pass`);
    expect(r.refs.filter((x) => x.role === 'extends').map((x) => x.name).sort()).toEqual(['Base', 'Mixin']);
  });

  test('a capitalised bare call is treated as construction', () => {
    const r = run(`def f():\n    return User()`);
    expect(r.refs.find((x) => x.name === 'User')?.role).toBe('new');
  });

  test('literal arguments are captured, and f-strings become patterns', () => {
    const r = run(`
register("ready", 5)
register(f"user_{id}")
`);
    const calls = r.refs.filter((x) => x.name === 'register');
    expect(calls[0]!.meta?.args).toEqual([
      { kind: 'string', value: 'ready' },
      { kind: 'int', value: 5 },
    ]);
    expect((calls[1]!.meta?.args as { kind: string }[])[0]!.kind).toBe('pattern');
  });
});
