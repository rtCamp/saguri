import { fileURLToPath } from 'node:url';
import { before, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';

import { FileParser, type ExtractResult } from '@saguri/parse';

const grammarPath = fileURLToPath(new URL('../../../grammars/tree-sitter-php.wasm', import.meta.url));
import { extractPhp } from './extract.ts';

let parser: FileParser;

before(async () => {
  parser = await FileParser.create([{ id: 'php', grammarPath, extract: extractPhp }]);
});

const run = (source: string): ExtractResult =>
  parser.parse({ path: 'test.php', source, languageId: 'php' }).result;

const sym = (r: ExtractResult, qname: string) => r.symbols.find((s) => s.qname === qname);

describe('file symbol', () => {
  test('every file gets one, so top-level code has something to attribute to', () => {
    // Without it, a top-level add_action() in a plugin bootstrap has no
    // enclosing symbol and produces no edge at all. Measured on WordPress core:
    // 1131 of 1636 hook registrations are written at top level.
    const r = run(`<?php add_action('init', 'boot');`);
    const file = r.symbols.find((s) => s.kind === 'file');
    expect(file?.qname).toBe('test.php');

    const ref = r.refs.find((x) => x.name === 'add_action');
    const fileScope = r.scopes.find((s) => s.kind === 'file');
    expect(ref?.scopeLocalId).toBe(fileScope!.localId);
    expect(file?.opensScopeLocalId).toBe(fileScope!.localId);
  });
});

describe('symbols and qualified names', () => {
  test('namespaces qualify classes, methods, properties, and constants', () => {
    const r = run(`<?php
namespace App\\Services;
class Mailer {
  const RETRIES = 3;
  private ?string $host = null;
  public function send(string $to): bool { return true; }
}
function helper(): void {}
`);
    expect(sym(r, 'App\\Services\\Mailer')?.kind).toBe('class');
    expect(sym(r, 'App\\Services\\Mailer::send')?.kind).toBe('method');
    expect(sym(r, 'App\\Services\\Mailer::$host')?.kind).toBe('property');
    expect(sym(r, 'App\\Services\\Mailer::RETRIES')?.kind).toBe('constant');
    expect(sym(r, 'App\\Services\\helper')?.kind).toBe('function');
  });

  test('interfaces, traits, and enums are distinct kinds', () => {
    const r = run(`<?php
interface Runner {}
trait Loggable {}
enum Status: string { case Open = 'open'; }
`);
    expect(sym(r, 'Runner')?.kind).toBe('interface');
    expect(sym(r, 'Loggable')?.kind).toBe('trait');
    expect(sym(r, 'Status')?.kind).toBe('class');
    expect(sym(r, 'Status::Open')?.kind).toBe('constant');
  });

  test('a global file has no namespace prefix', () => {
    expect(sym(run('<?php function top() {}'), 'top')).toBeDefined();
  });

  test('anonymous functions get a stable ordinal, never a line number', () => {
    const source = `<?php $a = function() {}; $b = fn() => 1;`;
    const first = run(source).symbols.filter((s) => s.meta?.anonymous);
    // Same source, but shifted down: ids must not move.
    const shifted = run(`<?php\n\n\n${source.slice(6)}`).symbols.filter((s) => s.meta?.anonymous);

    expect(first).toHaveLength(2);
    expect(first.map((s) => s.discriminator)).toEqual(['0', '1']);
    expect(shifted.map((s) => s.qname)).toEqual(first.map((s) => s.qname));
  });
});

describe('documentation', () => {
  test('a real docblock is captured and stripped', () => {
    const r = run(`<?php
/**
 * Sends the thing.
 */
function send() {}
`);
    expect(sym(r, 'send')?.doc).toBe('Sends the thing.');
  });

  test('a distant comment is not treated as documentation', () => {
    const r = run(`<?php
/** unrelated */

function send() {}
`);
    expect(sym(r, 'send')?.doc).toBeUndefined();
  });

  test('documentation is never synthesised when absent', () => {
    expect(sym(run('<?php function bare() {}'), 'bare')?.doc).toBeUndefined();
  });
});

describe('bindings', () => {
  test('use statements bind the short name to the qualified target', () => {
    const r = run(`<?php
namespace App;
use App\\Models\\User;
use App\\Models\\Post as Entry;
`);
    const user = r.bindings.find((b) => b.localName === 'User');
    const entry = r.bindings.find((b) => b.localName === 'Entry');
    expect(user?.targetQname).toBe('App\\Models\\User');
    expect(entry?.targetQname).toBe('App\\Models\\Post');
  });

  test('self and static bind to the enclosing class', () => {
    const r = run(`<?php namespace App; class Repo { public function f() {} }`);
    const self = r.bindings.find((b) => b.localName === 'self');
    expect(self?.targetQname).toBe('App\\Repo');
    expect(r.bindings.find((b) => b.localName === 'static')?.targetQname).toBe('App\\Repo');
  });

  test('typed parameters bind the variable to its type', () => {
    const r = run(`<?php class C { function f(\\App\\Mailer $mailer, ?Logger $log) {} }`);
    const mailer = r.bindings.find((b) => b.localName === '$mailer');
    const log = r.bindings.find((b) => b.localName === '$log');
    expect(mailer?.targetQname).toBe('App\\Mailer');
    expect(log?.targetQname).toBe('Logger');
  });
});

describe('references', () => {
  test('free function calls, method calls, and static calls each record a receiver', () => {
    const r = run(`<?php
class C {
  function f() {
    helper();
    $this->run();
    self::make();
    $repo->find(1);
  }
}
`);
    const byName = (n: string) => r.refs.find((x) => x.name === n);
    expect(byName('helper')?.receiver).toBeNull();
    expect(byName('run')?.receiver).toBe('$this');
    expect(byName('make')?.receiver).toBe('self');
    expect(byName('find')?.receiver).toBe('$repo');
  });

  test('extends and implements are references, so they resolve through scope', () => {
    const r = run(`<?php
namespace App;
use Vendor\\Base;
class C extends Base implements Runner, Countable {}
`);
    expect(r.refs.find((x) => x.role === 'extends')?.name).toBe('Base');
    expect(
      r.refs
        .filter((x) => x.role === 'implements')
        .map((x) => x.name)
        .sort(),
    ).toEqual(['Countable', 'Runner']);
  });

  test('new records a constructor reference', () => {
    const r = run(`<?php $x = new \\App\\Mailer();`);
    const ref = r.refs.find((x) => x.role === 'new');
    expect(ref?.name).toBe('Mailer');
    expect(ref?.qualified).toBe('App\\Mailer');
  });

  test('dynamic calls are recorded as nothing rather than guessed', () => {
    // `$fn()` has no name to attribute; inventing one would be a false edge.
    expect(run(`<?php $fn(); ($a->b)();`).refs.filter((x) => x.role === 'call')).toHaveLength(0);
  });

  test('builtin return types are skipped, class return types are kept', () => {
    const r = run(`<?php class C { function a(): void {} function b(): \\App\\Mailer {} }`);
    const types = r.refs.filter((x) => x.role === 'return-type').map((x) => x.name);
    expect(types).toEqual(['Mailer']);
  });

  test('a top-level call outside any declaration is still recorded', () => {
    // A reference with no enclosing declaration is exactly the WordPress plugin
    // bootstrap case. The file scope carries it.
    const r = run(`<?php add_action('init', 'boot');`);
    const ref = r.refs.find((x) => x.name === 'add_action');
    expect(ref).toBeDefined();
    expect(ref?.scopeLocalId).not.toBeNull();
  });
});

describe('call arguments', () => {
  test('literal arguments are captured so framework passes need no AST', () => {
    const r = run(`<?php add_action('init', 'boot', 10, 1);`);
    expect(r.refs.find((x) => x.name === 'add_action')?.meta?.args).toEqual([
      { kind: 'string', value: 'init' },
      { kind: 'string', value: 'boot' },
      { kind: 'int', value: 10 },
      { kind: 'int', value: 1 },
    ]);
  });

  test('array callbacks and closures are distinguishable', () => {
    const r = run(`<?php
add_action('a', [$this, 'handle']);
add_action('b', function() {});
`);
    const args = r.refs.filter((x) => x.name === 'add_action').map((x) => (x.meta?.args as unknown[])?.[1]);
    expect(args[0]).toEqual({ kind: 'array', value: ['$this', 'handle'] });
    expect((args[1] as { kind: string }).kind).toBe('closure');
  });

  test('an interpolated string becomes a pattern, never a false literal', () => {
    // Reporting `save_post_` as a literal would invent a hook of that name and
    // attach every handler to it.
    const r = run(`<?php do_action("save_post_{$type}");`);
    const args = r.refs.find((x) => x.name === 'do_action')?.meta?.args as {
      kind: string;
      prefix?: string;
    }[];
    expect(args[0]?.kind).toBe('pattern');
    expect(args[0]?.prefix).toBe('save_post_');
  });

  test('escapes and multi-part literals still read as one complete string', () => {
    const r = run(`<?php do_action('a_b'); do_action("plain");`);
    const values = r.refs
      .filter((x) => x.name === 'do_action')
      .map((x) => (x.meta?.args as { value: string }[])[0]?.value);
    expect(values).toEqual(['a_b', 'plain']);
  });

  test('a string-literal class constant records its value', () => {
    const r = run(`<?php
class Cron { public const HOOK = 'daily_cleanup'; const N = 3; const P = self::HOOK . '_x'; const Q = "q"; }
const TOP = 'top';
enum E: string { case A = 'a'; }
`);
    expect(sym(r, 'Cron::HOOK')?.meta?.value).toBe('daily_cleanup');
    expect(sym(r, 'Cron::Q')?.meta?.value).toBe('q');
    expect(sym(r, 'TOP')?.meta?.value).toBe('top');
    expect(sym(r, 'Cron::N')?.meta?.value).toBe(undefined);
    expect(sym(r, 'Cron::P')?.meta?.value).toBe(undefined);
    expect(sym(r, 'E::A')?.meta?.value).toBe(undefined);
  });

  test('a string property default records its value, and reassigned properties are listed on the class', () => {
    const r = run(`<?php
class Ctl {
  protected $namespace = 'acme';
  protected $version = "1";
  protected $base;
  protected $list = [];
  protected static $shared = 'no';
  public function __construct() { $this->base = 'x'; $this->version .= '.0'; }
}`);
    expect(sym(r, 'Ctl::$namespace')?.meta?.value).toBe('acme');
    expect(sym(r, 'Ctl::$version')?.meta?.value).toBe('1');
    expect(sym(r, 'Ctl::$base')?.meta?.value).toBe(undefined);
    expect(sym(r, 'Ctl::$base')?.meta?.default).toBe(undefined);
    expect(sym(r, 'Ctl::$list')?.meta?.default).toBe(true);
    expect(sym(r, 'Ctl::$list')?.meta?.value).toBe(undefined);
    expect(sym(r, 'Ctl::$shared')?.meta?.default).toBe(true);
    expect(sym(r, 'Ctl')?.meta?.assigns).toEqual(['base', 'version']);
  });

  test('a concatenation keeps its literal, constant and $this property pieces beside the text', () => {
    const r = run(`<?php
namespace App;
class Ctl { function f() { register_rest_route( $this->namespace . '/v' . self::V, '/' . $x, [ Items::class, 'get' ] ); } }`);
    const args = r.refs.find((x) => x.name === 'register_rest_route')!.meta!.args as {
      kind: string;
      value: unknown;
      concat?: unknown[];
    }[];
    expect(args[0]!.kind).toBe('expr');
    expect(args[0]!.concat).toEqual([
      { kind: 'property', target: 'App\\Ctl::$namespace', raw: '$this->namespace', late: true },
      { kind: 'string', value: '/v' },
      { kind: 'const', target: 'App\\Ctl::V', raw: 'self::V' },
    ]);
    expect(args[1]!.concat).toEqual([
      { kind: 'string', value: '/' },
      { kind: 'expr', value: '$x' },
    ]);
    expect(args[2]!.value).toEqual(['App\\Items', 'get']);
  });

  test('only a list of arrays passed directly as an argument keeps per-item structure', () => {
    const r = run(`<?php
acf_add_local_field_group( [ 'key' => 'g', 'fields' => [ [ 'key' => 'f1', 'sub_fields' => [ [ 'key' => 's1' ] ] ], [ 'key' => 'f2' ] ] ] );
register_rest_route( 'a/v1', '/x', [ [ 'methods' => 'GET', 'callback' => 'get_x' ], [ 'methods' => 'POST', 'callback' => 'post_x' ] ] );`);
    const meta = (name: string) =>
      r.refs.find((x) => x.name === name)!.meta!.args as Record<string, unknown>[];
    // Nested lists of arrays (ACF fields, sub_fields) are not duplicated as `items`.
    const group = meta('acf_add_local_field_group')[0]!;
    expect(group.items).toBe(undefined);
    expect(JSON.stringify(group).includes('"items"')).toBe(false);
    // The routes argument of register_rest_route is, and keeps each option set.
    const routes = meta('register_rest_route')[2]! as {
      items?: { properties: Record<string, { value: unknown }> }[];
    };
    expect(routes.items?.map((item) => item.properties.callback!.value)).toEqual(['get_x', 'post_x']);
  });

  test('self::, static::, parent::, Class:: and bare constant arguments are constant references, not expr', () => {
    const r = run(`<?php
namespace App;
use Lib\\Hooks as H;
class Cron extends Base {
  function f() {
    add_action(self::HOOK, 'a');
    f(static::HOOK);
    f(parent::HOOK);
    f(Other::HOOK);
    f(H::SAVED);
    f(\\Abs\\K::X);
    f(MY_CONST);
    f(\\GLOBAL_C);
    f(Other::class);
  }
}
`);
    const first = r.refs
      .filter((x) => x.name === 'add_action' || x.name === 'f')
      .map((x) => (x.meta?.args as Record<string, unknown>[])[0]);
    expect(first[0]).toEqual({ kind: 'const', target: 'App\\Cron::HOOK', raw: 'self::HOOK' });
    expect(first[1]).toEqual({ kind: 'const', target: 'App\\Cron::HOOK', raw: 'static::HOOK', late: true });
    expect(first[2]).toEqual({ kind: 'const', target: 'App\\Cron::HOOK', raw: 'parent::HOOK', parent: true });
    expect(first[3]).toEqual({ kind: 'const', target: 'App\\Other::HOOK', raw: 'Other::HOOK' });
    expect(first[4]).toEqual({ kind: 'const', target: 'Lib\\Hooks::SAVED', raw: 'H::SAVED' });
    expect(first[5]).toEqual({ kind: 'const', target: 'Abs\\K::X', raw: '\\Abs\\K::X' });
    expect(first[6]).toEqual({
      kind: 'const',
      target: 'App\\MY_CONST',
      fallback: 'MY_CONST',
      raw: 'MY_CONST',
    });
    expect(first[7]).toEqual({ kind: 'const', target: 'GLOBAL_C', raw: '\\GLOBAL_C' });
    expect(first[8]?.kind).toBe('expr');
  });

  test('constant targets follow use const, namespace aliases and namespace\\ the way PHP resolves them', () => {
    const r = run(`<?php
namespace App;
use const Lib\\HOOK as H;
use const Lib\\Plain;
use function Lib\\L;
use Lib as L;
use Other\\Klass;
function f() {
  g(H);
  g(L\\HOOK);
  g(l\\HOOK);
  g(namespace\\X);
  g(Plain);
  g(h);
  g(klass::C);
  g(Klass\\Sub::C);
}
`);
    const first = r.refs
      .filter((x) => x.name === 'g')
      .map((x) => (x.meta?.args as Record<string, unknown>[])[0]);
    // `use const` names one constant: no namespace prefix and no global fallback.
    expect(first[0]).toEqual({ kind: 'const', target: 'Lib\\HOOK', raw: 'H' });
    // A qualified name's first segment goes through class/namespace imports, case-insensitively,
    // never through `use function` or `use const`.
    expect(first[1]).toEqual({ kind: 'const', target: 'Lib\\HOOK', raw: 'L\\HOOK' });
    expect(first[2]).toEqual({ kind: 'const', target: 'Lib\\HOOK', raw: 'l\\HOOK' });
    expect(first[3]).toEqual({ kind: 'const', target: 'App\\X', raw: 'namespace\\X' });
    expect(first[4]).toEqual({ kind: 'const', target: 'Lib\\Plain', raw: 'Plain' });
    // Constant imports are case-sensitive.
    expect(first[5]).toEqual({ kind: 'const', target: 'App\\h', fallback: 'h', raw: 'h' });
    // Class imports are not.
    expect(first[6]).toEqual({ kind: 'const', target: 'Other\\Klass::C', raw: 'klass::C' });
    expect(first[7]).toEqual({ kind: 'const', target: 'Other\\Klass\\Sub::C', raw: 'Klass\\Sub::C' });
  });

  test('grouped use imports bind each member with its prefix and alias', () => {
    const r = run(`<?php
namespace App;
use Lib\\{K, Sub\\Other as O};
use const Lib\\{HOOK as H};
use Lib\\{const PLAIN, function fn_x};
function f() { g(K::HOOK); g(O::HOOK); g(H); g(PLAIN); g(Fn_x\\Y::Z); }
`);
    const first = r.refs
      .filter((x) => x.name === 'g')
      .map((x) => (x.meta?.args as Record<string, unknown>[])[0]);
    expect(first[0]).toEqual({ kind: 'const', target: 'Lib\\K::HOOK', raw: 'K::HOOK' });
    expect(first[1]).toEqual({ kind: 'const', target: 'Lib\\Sub\\Other::HOOK', raw: 'O::HOOK' });
    expect(first[2]).toEqual({ kind: 'const', target: 'Lib\\HOOK', raw: 'H' });
    expect(first[3]).toEqual({ kind: 'const', target: 'Lib\\PLAIN', raw: 'PLAIN' });
    // A grouped `function` import is not a class alias.
    expect(first[4]).toEqual({ kind: 'const', target: 'App\\Fn_x\\Y::Z', raw: 'Fn_x\\Y::Z' });
    expect(r.bindings.filter((b) => b.kind === 'use').map((b) => [b.localName, b.targetQname])).toEqual([
      ['K', 'Lib\\K'],
      ['O', 'Lib\\Sub\\Other'],
      ['H', 'Lib\\HOOK'],
      ['PLAIN', 'Lib\\PLAIN'],
      ['fn_x', 'Lib\\fn_x'],
    ]);
  });

  test('self, static and parent are recognised in any case', () => {
    const r = run(`<?php
class C extends P { function f() { g(PARENT::HOOK); g(Self::HOOK); g(STATIC::HOOK); } }
`);
    const first = r.refs
      .filter((x) => x.name === 'g')
      .map((x) => (x.meta?.args as Record<string, unknown>[])[0]);
    expect(first[0]).toEqual({ kind: 'const', target: 'C::HOOK', raw: 'PARENT::HOOK', parent: true });
    expect(first[1]).toEqual({ kind: 'const', target: 'C::HOOK', raw: 'Self::HOOK' });
    expect(first[2]).toEqual({ kind: 'const', target: 'C::HOOK', raw: 'STATIC::HOOK', late: true });
  });

  test('relative constants in a trait are marked for the consuming class to resolve', () => {
    const r = run(`<?php
trait T { function f() { g(self::HOOK); g(parent::HOOK); g(static::HOOK); g(T::HOOK); } }
`);
    const first = r.refs
      .filter((x) => x.name === 'g')
      .map((x) => (x.meta?.args as Record<string, unknown>[])[0]);
    expect(first[0]).toEqual({ kind: 'const', target: 'T::HOOK', raw: 'self::HOOK', trait: true });
    expect(first[1]).toEqual({
      kind: 'const',
      target: 'T::HOOK',
      raw: 'parent::HOOK',
      parent: true,
      trait: true,
    });
    expect(first[2]).toEqual({
      kind: 'const',
      target: 'T::HOOK',
      raw: 'static::HOOK',
      late: true,
      trait: true,
    });
    expect(first[3]).toEqual({ kind: 'const', target: 'T::HOOK', raw: 'T::HOOK' });
  });
});

describe('imports', () => {
  test('use and require are both recorded for dependency tracking', () => {
    const r = run(`<?php
namespace App;
use App\\Models\\User;
require_once 'bootstrap.php';
`);
    expect(r.imports.find((i) => i.kind === 'use')?.specifier).toBe('App\\Models\\User');
    expect(r.imports.find((i) => i.kind === 'require')?.specifier).toBe('bootstrap.php');
  });
});

describe('resilience', () => {
  test('a file with syntax errors still yields partial data', () => {
    const outcome = parser.parse({
      path: 'broken.php',
      source: '<?php class Broken { public function ok() {} ',
      languageId: 'php',
    });
    expect(outcome.hasErrors).toBe(true);
    expect(outcome.result.symbols.length).toBeGreaterThan(0);
  });

  test('an empty file yields only its file symbol', () => {
    const symbols = run('<?php').symbols;
    expect(symbols).toHaveLength(1);
    expect(symbols[0]).toMatchObject({ kind: 'file', qname: 'test.php' });
  });
});

describe('anonymous classes', () => {
  test('an anonymous class owns its body, so $this is not the enclosing class', () => {
    // `new class extends X {}` has no class_declaration node. Visited without a
    // scope of its own, its methods take the enclosing class's qname and their
    // `$this` binds to it -- which is how `$this->get_tag()` inside the
    // anonymous processor in WordPress's class-wp-block.php was looked up on
    // WP_Block. Seven files in wp-includes use `new class`.
    const r = run(`<?php
class WP_Block {
  private function processor() {
    return new class('', WP_HTML_Processor::UNLOCK) extends WP_HTML_Processor {
      public function replace_text($text) { return $this->get_tag(); }
    };
  }
}
`);
    const anon = r.symbols.find((s) => s.name === 'class@anonymous');
    expect(anon?.qname).toBe('test.php:WP_Block{class#0}');
    expect(anon?.kind).toBe('class');
    expect(anon?.meta?.anonymous).toBe(true);

    // The method belongs to the anonymous class, not to WP_Block.
    expect(sym(r, 'test.php:WP_Block{class#0}::replace_text')?.kind).toBe('method');
    expect(sym(r, 'WP_Block::replace_text')).toBeUndefined();

    // And `$this` inside it points at the anonymous class.
    const methodScope = r.symbols.find((s) => s.qname === 'test.php:WP_Block{class#0}::replace_text');
    const self = r.bindings.find(
      (b) => b.localName === '$this' && b.targetQname === 'test.php:WP_Block{class#0}',
    );
    expect(self).toBeDefined();
    expect(methodScope).toBeDefined();

    // The base class is still an extends reference, and the constructor
    // argument is still a reference in the enclosing method.
    expect(r.refs.some((x) => x.role === 'extends' && x.name === 'WP_HTML_Processor')).toBe(true);
  });

  test('ordinals number classes and closures separately', () => {
    const r = run(`<?php
$f = function () {};
$a = new class {};
$b = new class {};
`);
    const names = r.symbols
      .filter((s) => s.meta?.anonymous)
      .map((s) => s.qname)
      .sort();
    expect(names).toEqual(['test.php:{class#0}', 'test.php:{class#1}', 'test.php:{closure#0}']);
  });
});

describe('parent', () => {
  test('`parent` binds to the base class, like self and $this', () => {
    // `parent::seal()` is as precisely typed as `$this->seal()`. Unbound, it
    // resolved by bare name -- which in sodium_compat means the wrong one of
    // two classes that both declare it.
    const r = run(`<?php
namespace App;
class Base {}
class Child extends Base {
  public function go() { return parent::go(); }
}
`);
    // With no `use` above it, `extends Base` in a namespace is that namespace's.
    const parent = r.bindings.find((b) => b.localName === 'parent');
    expect(parent?.targetQname).toBe('App\\Base');
    // An imported one stays as written: the import's own binding answers it.
    const imported = run(`<?php\nnamespace App;\nuse Lib\\Base;\nclass Child extends Base {}`);
    expect(imported.bindings.find((b) => b.localName === 'parent')?.targetQname).toBe('Base');

    // No base class, no binding: `parent::` in a class that extends nothing is
    // a PHP error, and inventing a target for it would be worse than silence.
    const orphan = run(`<?php class Lonely { public function go() { return parent::go(); } }`);
    expect(orphan.bindings.some((b) => b.localName === 'parent')).toBe(false);
  });
});

describe('arity', () => {
  test('a declaration records the argument counts it accepts', () => {
    const r = run(`<?php
function stub() {}
function real($text, $domain = 'default') {}
function variadic($first, ...$rest) {}
function args() { return func_get_args(); }
class C { public function m(private int $x, ?string $y = null) {} }
`);
    expect(sym(r, 'stub')?.meta?.arity).toEqual({ min: 0, max: 0 });
    expect(sym(r, 'real')?.meta?.arity).toEqual({ min: 1, max: 2 });
    expect(sym(r, 'variadic')?.meta?.arity).toEqual({ min: 1, max: null });
    // Declares nothing and accepts anything: PHP tolerates extra arguments, so
    // a body reading func_get_args() has no upper bound. 17 files in WordPress
    // core do this, and treating them as zero-argument would be a false answer.
    expect(sym(r, 'args')?.meta?.arity).toEqual({ min: 0, max: null });
    // A promoted constructor property is still a parameter.
    expect(sym(r, 'C::m')?.meta?.arity).toEqual({ min: 1, max: 2 });
  });

  test('a call records how many arguments it passes, unless it spreads', () => {
    const r = run(`<?php
label('Save');
nothing();
spread(...$args);
`);
    expect(r.refs.find((x) => x.name === 'label')?.meta?.argc).toBe(1);
    expect(r.refs.find((x) => x.name === 'nothing')?.meta?.argc).toBe(0);
    // Unknown, and an unknown count must rule nothing out -- so it is absent
    // rather than wrong.
    expect(r.refs.find((x) => x.name === 'spread')?.meta?.argc).toBeUndefined();
  });
});

describe('types stated outside a signature', () => {
  test('an element assignment types only that exact element', () => {
    const r = run(`<?php function go() { $f[0] = new Int64(); $f[0]->toInt64(); $f[2]->other(); }`);
    expect(r.bindings.find((b) => b.localName === '$f[0]')?.targetQname).toBe('Int64');
    expect(r.refs.find((x) => x.name === 'toInt64')?.receiver).toBe('$f[0]');
    expect(r.refs.find((x) => x.name === 'other')?.receiver).toBe('$f[2]');
  });

  test('an @var array element type binds indexed receivers', () => {
    const r = run(`<?php
/** @var Int64[] $f */
function go() { $f[2]->toInt64(); }
`);
    expect(r.bindings.find((b) => b.localName === '$f[]')?.targetQname).toBe('Int64');
  });
  test('an assignment of `new` types the local it assigns', () => {
    const r = run(`<?php
function edit() {
  $errors = new WP_Error();
  $errors->add('pass', 'nope');
  $dynamic = make_something();
  $dynamic->go();
}
`);
    const bound = (name: string) => r.bindings.find((b) => b.localName === name);
    expect(bound('$errors')?.targetQname).toBe('WP_Error');
    expect(bound('$errors')?.kind).toBe('assign');
    // Anything other than a `new` names no class, so nothing is recorded: a
    // guessed type is worse than an unknown one.
    expect(bound('$dynamic')).toBeUndefined();
  });

  test('a property type is a field binding on the class scope', () => {
    const r = run(`<?php
class Store {
  /** @var Reader */
  private $legacy;
  private Writer $typed;
  private string $name = '';
  /** @var Reader|Writer */
  private $either;
  public function __construct(private Logger $log) {}
}
`);
    const classScope = r.scopes.find((s) => s.kind === 'class')!.localId;
    const field = (name: string) =>
      r.bindings.find((b) => b.localName === name && b.scopeLocalId === classScope);

    // The docblock is often the only place the type appears in PHP this old.
    expect(field('$this->legacy')?.targetQname).toBe('Reader');
    expect(field('$this->typed')?.targetQname).toBe('Writer');
    // A promoted constructor parameter declares a property too.
    expect(field('$this->log')?.targetQname).toBe('Logger');
    // `string` names no declaration, and a union names two: neither is a type
    // the resolver can look a member up on.
    expect(field('$this->name')).toBeUndefined();
    expect(field('$this->either')).toBeUndefined();
  });

  test('`$this->prop = new Foo()` types the property, not just the method', () => {
    const r = run(`<?php
class Store {
  public function boot() { $this->cache = new Cache(); }
  public function use() { return $this->cache->get('k'); }
}
`);
    const classScope = r.scopes.find((s) => s.kind === 'class')!.localId;
    const binding = r.bindings.find((b) => b.localName === '$this->cache');
    // On the class scope: `$this->cache` means the same thing in every method.
    expect(binding?.scopeLocalId).toBe(classScope);
    expect(binding?.targetQname).toBe('Cache');
    expect(binding?.kind).toBe('field');
  });

  test('`instanceof` types the guarded block, and only the guarded block', () => {
    const r = run(`<?php
class File {
  public $headers;
  public function go($res) {
    $this->headers = wp_remote_retrieve_headers($res);
    if ($this->headers instanceof \\WpOrg\\Requests\\Utility\\CaseInsensitiveDictionary) {
      $this->headers = $this->headers->getAll();
    }
    return $this->headers;
  }
}
`);
    const block = r.scopes.find((s) => s.kind === 'block');
    expect(block).toBeDefined();
    const narrowed = r.bindings.find((b) => b.scopeLocalId === block!.localId);
    expect(narrowed?.localName).toBe('$this->headers');
    expect(narrowed?.targetQname).toBe('WpOrg\\Requests\\Utility\\CaseInsensitiveDictionary');

    // The call inside the guard is attributed to the block, so the narrowed
    // type is the nearest binding for it and the property's own type is not
    // overwritten anywhere else.
    const call = r.refs.find((x) => x.name === 'getAll');
    expect(call?.scopeLocalId).toBe(block!.localId);
  });

  test('an if with no instanceof test opens no scope', () => {
    const r = run(`<?php function f($flag) { if ($flag) { go(); } }`);
    expect(r.scopes.some((s) => s.kind === 'block')).toBe(false);
    expect(r.refs.some((x) => x.name === 'go')).toBe(true);
  });
});

describe('docblocks as declarations', () => {
  test('@param and @return type code that declares nothing', () => {
    // sodium_compat is PHP 5 code: no parameter types, no return types, and
    // every type in a docblock. Ignoring them leaves a whole subtree of
    // WordPress untyped.
    const r = run(`<?php
class Math {
  /**
   * @param Int64 $start
   * @param int $times
   * @return Int64
   */
  public function twice($start, $times) { return $start; }

  /** @return Int64|Int32 */
  public function either() {}

  /** @return $this */
  public function self_ish() {}
}
`);
    expect(r.bindings.find((b) => b.localName === '$start')?.targetQname).toBe('Int64');
    // A builtin names no declaration to reach.
    expect(r.bindings.find((b) => b.localName === '$times')?.targetQname).toBeNull();

    const returns = r.refs.filter((x) => x.role === 'return-type');
    expect(returns.map((x) => x.name)).toEqual(['Int64']);
    // A union states nothing single, and `$this` is not a class name.
    expect(returns).toHaveLength(1);
  });

  test('a call records the local it is assigned to, and a receiver that is a call', () => {
    const r = run(`<?php
function go($start) {
  $carry = $start->shift();
  return $carry->shift()->value();
}
`);
    const shift = r.refs.filter((x) => x.name === 'shift');
    expect(shift[0]?.meta?.assigns).toBe('$carry');

    // The chained call points at the inner call's reference by offset, which is
    // what the resolver joins to once that reference has an answer.
    const value = r.refs.find((x) => x.name === 'value');
    expect(value?.meta?.receiverRefOff).toBe(shift[1]?.off);
  });

  test('argument counts survive alongside the assignment it records', () => {
    // Two `meta` objects spread into one reference silently keeps the last, and
    // this is the test that would have caught it: three correct answers were
    // lost to it before the labelled sample said so.
    const r = run(`<?php $value = apply_filters('the_content', $content);`);
    const ref = r.refs.find((x) => x.name === 'apply_filters');
    expect(ref?.meta?.argc).toBe(2);
    expect(ref?.meta?.assigns).toBe('$value');
  });
  test('a string with an escape sequence is read as its decoded value', () => {
    // Joining only the plain text of "cleanup\x5fjob" would invent `cleanupjob`.
    const r = run(`<?php
class Cron { const HOOK = "cleanup\\x5fjob"; const OK = 'cleanup_job'; }
add_action("cleanup\\x5fjob", 'h');
`);
    const consts = r.symbols.filter((s) => s.kind === 'constant');
    expect(consts.find((s) => s.name === 'HOOK')?.meta?.value).toBe('cleanup_job');
    expect(consts.find((s) => s.name === 'OK')?.meta?.value).toBe('cleanup_job');
    const call = r.refs.find((x) => x.name === 'add_action');
    expect((call?.meta?.args as unknown[] | undefined)?.[0]).toEqual({
      kind: 'string',
      value: 'cleanup_job',
    });
  });

  test('escapes decode by quote style and stay literals, never a bogus prefix pattern', () => {
    // tree-sitter emits escape nodes for `\\` and `\'` even in single quotes.
    const r = run(`<?php
add_action('App\\\\Hooks::boot', 'h');
add_action('my\\'hook', 'h');
add_action('a\\nb', 'h');
add_action("c\\x5fd\\n\\\\e\\$f\\u{41}\\101\\q", 'h');
add_action('\\'lead', 'h');
add_action("bin\\xffary", 'h');
add_action("pre\\x5f{$x}_post", 'h');
`);
    const first = r.refs.filter((x) => x.name === 'add_action').map((x) => (x.meta?.args as unknown[])[0]);
    expect(first[0]).toEqual({ kind: 'string', value: 'App\\Hooks::boot' });
    expect(first[1]).toEqual({ kind: 'string', value: "my'hook" });
    // Single quotes leave `\n` alone.
    expect(first[2]).toEqual({ kind: 'string', value: 'a\\nb' });
    expect(first[3]).toEqual({ kind: 'string', value: 'c_d\n\\e$fAA\\q' });
    expect(first[4]).toEqual({ kind: 'string', value: "'lead" });
    // A raw byte is not text: no literal, and the escape is a wildcard, not dropped.
    expect(first[5]).toEqual({
      kind: 'pattern',
      prefix: 'bin',
      segments: ['bin', '*', 'ary'],
      raw: '"bin\\xffary"',
    });
    expect((first[6] as { prefix: string }).prefix).toBe('pre_');
    expect((first[6] as { segments: string[] }).segments.join('')).toBe('pre_*_post');
  });
});

describe('global writes', () => {
  const writes = (r: ExtractResult, key = 'globalWrites') =>
    (r.symbols.find((s) => s.kind === 'file')?.meta?.[key] ?? []) as string[];

  test('a destructuring or loop target writes whole variables, not the ones it indexes', () => {
    const r = run(`<?php
[$a[$i], $b, 'k' => $c, $key => $d, [$e]] = f();
list($m, list($n)) = g();
foreach ($xs as $arr[$k]) {}
foreach ($xs as $o->p) {}
foreach ($xs as $fk => [$fv]) {}
`);
    expect(writes(r)).toEqual(['$b', '$c', '$d', '$e', '$fk', '$fv', '$m', '$n']);
  });

  test('a $GLOBALS element in a destructuring target writes that global', () => {
    const r = run(`<?php function f() { [$GLOBALS['x'], $local] = g(); }`);
    expect(writes(r)).toEqual(['$x']);
  });

  test('an increment or decrement writes', () => {
    const r = run(`<?php $i++; --$j; function f() { global $k; $k++; $local--; }`);
    expect(writes(r)).toEqual(['$i', '$j', '$k']);
  });

  test('only a plain `new` assignment is a typed write', () => {
    const r = run(`<?php
$typed = new Plug();
$made = make();
$GLOBALS['viaGlobals'] = new Plug();
$count .= 'x';
`);
    expect(writes(r)).toEqual(['$count', '$made', '$typed', '$viaGlobals']);
    expect(writes(r, 'untypedGlobalWrites')).toEqual(['$count', '$made', '$viaGlobals']);
  });
});

describe('receivers that dispatch on the runtime class', () => {
  test('$this and static dispatch; self and parent name a fixed class', () => {
    const r = run(`<?php namespace App; class Child extends Base { function f() {} }`);
    const kind = (name: string) => r.bindings.find((b) => b.localName === name)?.kind;
    expect(kind('$this')).toBe('this');
    expect(kind('static')).toBe('this');
    expect(kind('self')).toBe('self');
    expect(kind('parent')).toBe('parent');
  });
});

describe('a constant list of classes iterated by a loader', () => {
  const LOADER = `<?php
namespace App;
use App\\REST\\Example;
class Loader {
  const MODULES = [ Example::class, \\App\\Other::class, 'not-a-class' ];
  const NAMES = [ 'a', 'b' ];
  public function load() {
    foreach ( self::MODULES as $class_name ) { new $class_name(); }
    foreach ( static::MODULES as $key => $module ) { $module::instance(); }
    foreach ( self::NAMES as $name ) { new $name(); }
    foreach ( [ Example::class ] as $inline ) { new $inline(); }
    new $class_name();
  }
}`;

  test('new $class_name() constructs every class the constant lists', () => {
    const r = run(LOADER);
    const created = r.refs.filter((x) => x.role === 'new');
    expect(created.map((x) => [x.name, x.qualified ?? null])).toEqual([
      ['Example', null],
      ['Other', 'App\\Other'],
      ['Example', null],
    ]);
    // At the construction site, inside the method that does it.
    const site = LOADER.split('\n').findIndex((line) => line.includes('self::MODULES as')) + 1;
    expect(created[0]!.line).toBe(site);
    expect(created[1]!.line).toBe(site);
    expect(created[0]!.meta?.classList).toBe('self::MODULES');
  });

  test('a static call on the loop variable is a call on each listed class', () => {
    const r = run(LOADER);
    const calls = r.refs.filter((x) => x.name === 'instance');
    expect(calls.map((x) => x.receiver)).toEqual(['Example', '\\App\\Other']);
  });

  test('a list declared after the method is still found', () => {
    const r = run(`<?php class L {
  public function load() { foreach ( self::LIST as $c ) { new $c(); } }
  const LIST = [ A::class ];
}`);
    expect(r.refs.filter((x) => x.role === 'new').map((x) => x.name)).toEqual(['A']);
  });

  test('a static:: loop is marked late-bound, and a subclass records its own list', () => {
    const r = run(`<?php
namespace App;
class Base {
  const MODULES = [ A::class ];
  public function boot() { foreach ( static::MODULES as $c ) { new $c(); } foreach ( self::MODULES as $d ) { new $d(); } }
}
class Child extends Base { const MODULES = [ B::class ]; }
class Plain { const MODULES = [ C::class ]; }`);
    const created = r.refs.filter((x) => x.role === 'new');
    expect(
      created.map((x) => [
        x.name,
        x.meta?.staticList ?? null,
        x.meta?.listClass ?? null,
        x.meta?.listedIn ?? null,
      ]),
    ).toEqual([
      ['A', 'MODULES', 'App\\Base', null],
      ['A', null, null, null],
      // Only a class that extends another can be redeclaring a parent's list.
      ['B', null, null, 'MODULES'],
    ]);
    expect(created[2]!.qualified).toBe('App\\B');
  });

  test('a list in another class, or reassigned in the loop, is not assumed', () => {
    const r = run(`<?php
class A { const LIST = [ X::class ]; }
class B {
  public function f() { foreach ( self::LIST as $c ) { new $c(); } }
  public function g() { foreach ( A::LIST as $c ) { $c = 'Y'; new $c(); } }
}`);
    expect(r.refs.filter((x) => x.role === 'new')).toEqual([]);
  });
});

describe('a class named in extends, implements or use', () => {
  test('an unimported name means the class in the current namespace', () => {
    const r = run(`<?php
namespace App\\Types;
use Vendor\\Contracts\\Shape;
use Vendor\\Lib;
class Example extends Base implements Shape, Sub\\Marker, Lib\\Thing, \\Countable { use Helper; }`);
    const q = (name: string) => r.refs.find((x) => x.name === name && x.role !== 'call')?.qualified;
    expect(q('Base')).toBe('App\\Types\\Base');
    expect(q('Marker')).toBe('App\\Types\\Sub\\Marker');
    expect(q('Helper')).toBe('App\\Types\\Helper');
    expect(q('Countable')).toBe('Countable');
    // A bare imported name is the import's to answer; an imported prefix expands.
    expect(q('Shape')).toBeUndefined();
    expect(q('Thing')).toBe('Vendor\\Lib\\Thing');
  });

  test('outside a namespace the bare name is left to the resolver', () => {
    const r = run(`<?php class ftp_sockets extends ftp_base {}`);
    expect(r.refs.find((x) => x.name === 'ftp_base')?.qualified).toBeUndefined();
  });
});

describe('loader lists, as PHP reads them', () => {
  const news = (r: ExtractResult) =>
    r.refs.filter((x) => x.role === 'new').map((x) => [x.name, x.qualified ?? null]);

  test('a keyed registry lists its values', () => {
    const r = run(`<?php class L {
  const MODULES = [ 'mailer' => Mailer::class, 'cache' => Cache::class, ...self::MORE ];
  public function load() { foreach ( self::MODULES as $slug => $c ) { new $c(); } }
}`);
    expect(news(r)).toEqual([
      ['Mailer', null],
      ['Cache', null],
    ]);
  });

  test('entries resolve against the namespace and its imports', () => {
    const r = run(`<?php
namespace App;
use Vendor\\Imported;
class L {
  const MODULES = [ Local::class, Modules\\Nested::class, Imported::class, \\Root\\Abs::class ];
  public function load() { foreach ( self::MODULES as $c ) { new $c(); $c::boot(); } }
}`);
    expect(news(r)).toEqual([
      ['Local', 'App\\Local'],
      ['Nested', 'App\\Modules\\Nested'],
      ['Imported', null],
      ['Abs', 'Root\\Abs'],
    ]);
    expect(r.refs.filter((x) => x.name === 'boot').map((x) => x.receiver)).toEqual([
      '\\App\\Local',
      '\\App\\Modules\\Nested',
      'Imported',
      '\\Root\\Abs',
    ]);
  });

  test('a closure parameter or a nested loop rebinding the variable is not the listed class', () => {
    const r = run(`<?php class L {
  const MODULES = [ A::class ];
  public function load( $unknown ) {
    foreach ( self::MODULES as $c ) {
      $make = function ( $c ) { return new $c(); };
      $other = function () { return new $c(); };
      foreach ( $unknown as $c ) { new $c(); }
      foreach ( $unknown as $c => $v ) { new $c(); }
    }
  }
}`);
    expect(news(r)).toEqual([]);
  });

  test('a closure that captures the variable, or an arrow function, still sees the class', () => {
    const r = run(`<?php class L {
  const MODULES = [ A::class ];
  public function load() {
    foreach ( self::MODULES as $c ) {
      $make = function () use ( $c ) { return new $c(); };
      $arrow = fn() => new $c();
      $param = fn( $c ) => new $c();
    }
  }
}`);
    expect(news(r)).toEqual([
      ['A', null],
      ['A', null],
    ]);
  });
});

describe('method facts the hierarchy needs', () => {
  test('a constructor, private and protected methods and static ones say so', () => {
    const r = run(`<?php class K {
  public function __construct() {}
  private function hidden() {}
  private static function shared() {}
  protected function open() {}
  public function run() {}
}`);
    expect(sym(r, 'K::__construct')?.meta?.initializer).toBe(true);
    expect(sym(r, 'K::hidden')?.meta?.visibility).toBe('private');
    expect(sym(r, 'K::shared')?.meta?.visibility).toBe('private');
    expect(sym(r, 'K::shared')?.meta?.static).toBe(true);
    // Protected is recorded so a framework exposing only public methods can tell.
    expect(sym(r, 'K::open')?.meta?.visibility).toBe('protected');
    expect(sym(r, 'K::open')?.meta?.initializer).toBeUndefined();
    expect(sym(r, 'K::run')?.meta?.visibility).toBeUndefined();
  });
});

describe('loader lists, round two', () => {
  const news = (r: ExtractResult) =>
    r.refs.filter((x) => x.role === 'new').map((x) => [x.name, x.qualified ?? null]);

  test('an imported namespace prefix expands', () => {
    const r = run(`<?php
namespace App;
use Vendor\\Modules as Mods;
class L {
  const MODULES = [ Mods\\One::class ];
  public function load() { foreach ( self::MODULES as $c ) { new $c(); $c::boot(); } }
}`);
    expect(news(r)).toEqual([['One', 'Vendor\\Modules\\One']]);
    expect(r.refs.find((x) => x.name === 'boot')?.receiver).toBe('\\Vendor\\Modules\\One');
  });

  test('after a nested loop rebinds the variable, it no longer holds the listed class', () => {
    const r = run(`<?php class L {
  const MODULES = [ A::class ];
  public function load() {
    foreach ( self::MODULES as $c ) {
      new $c();
      foreach ( [ B::class ] as $c ) {}
      new $c();
    }
  }
}`);
    expect(news(r)).toEqual([['A', null]]);
  });

  test('static:: says it is late-bound, $this-> does not need to', () => {
    const r = run(`<?php class K { function f() { static::a(); $this->b(); self::c(); } }`);
    expect(r.refs.find((x) => x.name === 'a')?.meta?.lateBound).toBe(true);
    expect(r.refs.find((x) => x.name === 'b')?.meta?.lateBound).toBeUndefined();
    expect(r.refs.find((x) => x.name === 'c')?.meta?.lateBound).toBeUndefined();
  });
});

describe('loader lists, round three', () => {
  test('a closure assigning its own parameter does not cancel the loop', () => {
    const r = run(`<?php class L {
  const MODULES = [ A::class ];
  public function load() {
    foreach ( self::MODULES as $c ) { $cb = function ( $c ) { $c = 'other'; }; new $c(); }
  }
}`);
    expect(r.refs.filter((x) => x.role === 'new').map((x) => x.name)).toEqual(['A']);
  });

  test('an import in another namespace block does not expand this one', () => {
    const r = run(`<?php
namespace One { use Vendor\\First as Mods; class X extends Mods\\Base {} }
namespace Two { use Vendor\\Second as Mods; class Y extends Mods\\Base {} }`);
    const parents = r.refs.filter((x) => x.role === 'extends').map((x) => x.qualified);
    expect(parents).toEqual(['Vendor\\First\\Base', 'Vendor\\Second\\Base']);
  });
});
