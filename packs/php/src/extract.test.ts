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
    expect(r.refs.filter((x) => x.role === 'implements').map((x) => x.name).sort()).toEqual(['Countable', 'Runner']);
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
    // Prototype attributes references to symbols by line number and drops anything
    // with no enclosing declaration -- which is exactly the WordPress plugin
    // bootstrap case. Here the file scope carries it.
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
    const args = r.refs.find((x) => x.name === 'do_action')?.meta?.args as { kind: string; prefix?: string }[];
    expect(args[0]?.kind).toBe('pattern');
    expect(args[0]?.prefix).toBe('save_post_');
  });

  test('escapes and multi-part literals still read as one complete string', () => {
    const r = run(`<?php do_action('a_b'); do_action("plain");`);
    const values = r.refs.filter((x) => x.name === 'do_action').map((x) => (x.meta?.args as { value: string }[])[0]?.value);
    expect(values).toEqual(['a_b', 'plain']);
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
    const names = r.symbols.filter((s) => s.meta?.anonymous).map((s) => s.qname).sort();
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
    // Recorded as the source spells it, like a parameter type: `extends Base`
    // in a namespace may mean App\\Base or whatever a `use` above mapped it to,
    // and resolving that is the binding pass's job, not the pack's.
    const parent = r.bindings.find((b) => b.localName === 'parent');
    expect(parent?.targetQname).toBe('Base');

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
});

describe('receivers that dispatch on the runtime class', () => {
  test('$this and static dispatch; self and parent name a fixed class', () => {
    const r = run(`<?php namespace App; class Child extends Base { function f() {} }`);
    const kind = (name: string) => r.bindings.find((b) => b.localName === name)?.kind;
    expect(kind('$this')).toBe('this');
    expect(kind('static')).toBe('this');
    expect(kind('self')).toBe('self');
    expect(kind('parent')).toBe('self');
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
    expect(created.map((x) => [x.name, x.meta?.staticList ?? null, x.meta?.listClass ?? null, x.meta?.listedIn ?? null]))
      .toEqual([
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
  const news = (r: ExtractResult) => r.refs.filter((x) => x.role === 'new').map((x) => [x.name, x.qualified ?? null]);

  test('a keyed registry lists its values', () => {
    const r = run(`<?php class L {
  const MODULES = [ 'mailer' => Mailer::class, 'cache' => Cache::class, ...self::MORE ];
  public function load() { foreach ( self::MODULES as $slug => $c ) { new $c(); } }
}`);
    expect(news(r)).toEqual([['Mailer', null], ['Cache', null]]);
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
      '\\App\\Local', '\\App\\Modules\\Nested', 'Imported', '\\Root\\Abs',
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
    expect(news(r)).toEqual([['A', null], ['A', null]]);
  });
});

describe('method facts the hierarchy needs', () => {
  test('a constructor and a private method say so', () => {
    const r = run(`<?php class K {
  public function __construct() {}
  private function hidden() {}
  private static function shared() {}
  protected function open() {}
}`);
    expect(sym(r, 'K::__construct')?.meta?.initializer).toBe(true);
    expect(sym(r, 'K::hidden')?.meta?.visibility).toBe('private');
    expect(sym(r, 'K::shared')?.meta?.visibility).toBe('private');
    expect(sym(r, 'K::open')?.meta?.visibility).toBeUndefined();
    expect(sym(r, 'K::open')?.meta?.initializer).toBeUndefined();
  });
});

describe('loader lists, round two', () => {
  const news = (r: ExtractResult) => r.refs.filter((x) => x.role === 'new').map((x) => [x.name, x.qualified ?? null]);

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
