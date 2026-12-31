import { fileURLToPath } from 'node:url';
import { before, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';

import { FileParser, type ExtractResult } from '@saguri/parse';

const grammarPath = fileURLToPath(new URL('../../../grammars/tree-sitter-python.wasm', import.meta.url));
import { extractPython } from './extract.ts';

let parser: FileParser;
before(async () => {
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
    // Python documents with a docstring, not a preceding comment.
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
    expect(
      r.refs
        .filter((x) => x.role === 'extends')
        .map((x) => x.name)
        .sort(),
    ).toEqual(['Base', 'Mixin']);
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

  test('a comment between arguments is not one of them', () => {
    const r = run(`
enqueue(
    # runs after the request
    "app.jobs.close",
    5,
)
`);
    const call = r.refs.find((x) => x.name === 'enqueue');
    expect(call?.meta?.args).toEqual([
      { kind: 'string', value: 'app.jobs.close' },
      { kind: 'int', value: 5 },
    ]);
    expect(call?.meta?.argc).toBe(2);
  });
});

describe('arity', () => {
  test('both bounds are real in Python, and `self` is not counted', () => {
    const r = run(`
def plain(a, b=1):
    pass

def splat(a, *rest, **kw):
    pass

class Doc:
    def save(self, force=False):
        pass

    @staticmethod
    def build(a, b):
        pass

    @classmethod
    def load(cls, path):
        pass
`);
    expect(sym(r, 'plain')?.meta?.arity).toEqual({ min: 1, max: 2 });
    expect(sym(r, 'splat')?.meta?.arity).toEqual({ min: 1, max: null });
    // `doc.save()` passes no arguments, and the receiver supplies `self`:
    // counting it would make every method look like it needs one more.
    expect(sym(r, 'Doc.save')?.meta?.arity).toEqual({ min: 0, max: 1 });
    // A staticmethod has no implicit receiver, so both parameters count.
    expect(sym(r, 'Doc.build')?.meta?.arity).toEqual({ min: 2, max: 2 });
    // `cls` is implicit exactly like `self`.
    expect(sym(r, 'Doc.load')?.meta?.arity).toEqual({ min: 1, max: 1 });
  });

  test('a call records its argument count, unless it splats', () => {
    const r = run(`
f(1, 2)
g()
h(*xs)
i(**kw)
`);
    const argc = (name: string) => r.refs.find((x) => x.name === name)?.meta?.argc;
    expect(argc('f')).toBe(2);
    expect(argc('g')).toBe(0);
    expect(argc('h')).toBeUndefined();
    expect(argc('i')).toBeUndefined();
  });
});

describe('global writes', () => {
  const writes = (r: ExtractResult, key = 'globalWrites') =>
    (r.symbols.find((s) => s.kind === 'file')?.meta?.[key] ?? []) as string[];

  test('every module-level binding form writes the name', () => {
    const r = run(`
import os.path, sys as system
from m import x as alias, plain
if (walrus := make()): pass
with open() as handle, g() as (left, right): pass
try: pass
except E as err: pass
head, *rest = items
[*spread] = items
def fn(): pass
class Klass: pass
del gone
`);
    expect(writes(r)).toEqual([
      'Klass',
      'alias',
      'err',
      'fn',
      'handle',
      'head',
      'left',
      'os',
      'plain',
      'rest',
      'right',
      'spread',
      'system',
      'walrus',
    ]);
  });

  test('inside a function only names it declares global', () => {
    const r = run(`
def init():
    global store, helper
    with open() as store: pass
    def helper(): pass
    if (local := 1): pass
    class Local: pass
`);
    // `init` itself is a module-level `def`.
    expect(writes(r)).toEqual(['helper', 'init', 'store']);
  });

  test('only a stated type makes a typed write', () => {
    const r = run(`
typed = Store()
annotated: Store = make()
made = make()
counter += 1
`);
    expect(writes(r)).toEqual(['annotated', 'counter', 'made', 'typed']);
    expect(writes(r, 'untypedGlobalWrites')).toEqual(['counter', 'made']);
  });
});
