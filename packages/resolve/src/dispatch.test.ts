import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { callers, impactOf, lookup, trace } from '@saguri/query';
import { buildRegistry } from '@saguri/registry/packs';

import { resolve, OVERRIDE_DISPATCH_CONFIDENCE } from './index.ts';

/**
 * A call written against the class a method is declared on, landing in the
 * subclass that overrides it.
 *
 * `$this->register_routes()` in an abstract controller's constructor resolved
 * to the abstract declaration and nowhere else, so "who calls
 * ExampleController::register_routes" was empty and every trace through the
 * base class stopped at a body that never runs.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-dispatch-'));
  dirs.push(root);
  write(root, files);
  const registry = buildRegistry();
  const db = GraphDb.open({ path: ':memory:', root });
  await index({ root, db, registry });
  resolve({ db });
  return { db, root, registry };
}

const edge = (db: GraphDb, from: string, to: string, type = 'calls') =>
  db.db
    .query<{ confidence: number; meta: string }, [string, string, string]>(
      `SELECT e.confidence, e.meta FROM edges e
        JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst
        WHERE s.qname = ? AND d.qname = ? AND e.type = ?`,
    )
    .get(from, to, type);

const id = (db: GraphDb, qname: string) =>
  db.db.query<{ id: string }, [string]>(`SELECT id FROM symbols WHERE qname = ?`).get(qname)!.id;

const CONTROLLERS = {
  'inc/Framework/AbstractController.php': `<?php
namespace App\\Framework;
abstract class AbstractController {
  public function __construct() {
    $this->register_routes();
    static::get_slug();
    self::describe();
    $this->boot();
  }
  abstract public function register_routes(): void;
  public static function get_slug(): string { return 'base'; }
  public static function describe(): string { return 'base'; }
  protected function boot(): void {}
}`,
  'inc/REST/ExampleController.php': `<?php
namespace App\\REST;
use App\\Framework\\AbstractController;
class ExampleController extends AbstractController {
  public function register_routes(): void { $this->routes(); }
  public static function get_slug(): string { return 'example'; }
  public static function describe(): string { return 'example'; }
  private function routes(): void {}
}`,
  'inc/REST/OtherController.php': `<?php
namespace App\\REST;
use App\\Framework\\AbstractController;
final class OtherController extends AbstractController {
  public function register_routes(): void {}
}`,
};

describe('a call on the current object reaches the overrides', () => {
  test('$this->m() in a base class reaches every subclass override, below a direct call', async () => {
    const { db } = await build(CONTROLLERS);
    const base = 'App\\Framework\\AbstractController::__construct';

    // The declaration is still the direct answer, at its own confidence.
    expect(
      edge(db, base, 'App\\Framework\\AbstractController::register_routes')!.confidence,
    ).toBeGreaterThanOrEqual(0.9);

    for (const sub of ['App\\REST\\ExampleController', 'App\\REST\\OtherController']) {
      const e = edge(db, base, `${sub}::register_routes`);
      expect(e).toBeTruthy();
      expect(e!.confidence).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
      expect(JSON.parse(e!.meta).dispatch).toBe('override');
      expect(JSON.parse(e!.meta).call_sites[0].path).toBe('inc/Framework/AbstractController.php');
    }
    expect(OVERRIDE_DISPATCH_CONFIDENCE).toBeLessThanOrEqual(0.75);
    expect(OVERRIDE_DISPATCH_CONFIDENCE).toBeGreaterThanOrEqual(0.5);
  });

  test('static::m() dispatches late; self::m() does not', async () => {
    const { db } = await build(CONTROLLERS);
    const base = 'App\\Framework\\AbstractController::__construct';
    expect(edge(db, base, 'App\\REST\\ExampleController::get_slug')?.confidence).toBe(
      OVERRIDE_DISPATCH_CONFIDENCE,
    );
    // `self::` names the class the code is written in, whatever the object is.
    expect(edge(db, base, 'App\\Framework\\AbstractController::describe')).toBeTruthy();
    expect(edge(db, base, 'App\\REST\\ExampleController::describe')).toBeFalsy();
  });

  test('a subclass that does not override gets no edge, and parent:: is not dispatch', async () => {
    const { db } = await build({
      ...CONTROLLERS,
      'inc/REST/Child.php': `<?php
namespace App\\REST;
class Child extends ExampleController {
  public function register_routes(): void { parent::register_routes(); }
}`,
    });
    const base = 'App\\Framework\\AbstractController::__construct';
    expect(edge(db, base, 'App\\Framework\\AbstractController::boot')).toBeTruthy();
    expect(
      db.db
        .query(
          `SELECT count(*) c FROM edges WHERE json_extract(meta,'$.dispatch')='override'
      AND dst IN (SELECT id FROM symbols WHERE name='boot')`,
        )
        .get(),
    ).toEqual({ c: 0 });
    // A grandchild override is reachable from the base too.
    expect(edge(db, base, 'App\\REST\\Child::register_routes')?.confidence).toBe(
      OVERRIDE_DISPATCH_CONFIDENCE,
    );
    // `parent::register_routes()` is a fixed call to the parent's body.
    expect(
      edge(db, 'App\\REST\\Child::register_routes', 'App\\REST\\ExampleController::register_routes')!
        .confidence,
    ).toBeGreaterThanOrEqual(0.9);
    expect(edge(db, 'App\\REST\\Child::register_routes', 'App\\REST\\Child::register_routes')).toBeFalsy();
  });

  test('a call from a middle class reaches only its own descendants', async () => {
    const { db } = await build({
      'a.php': `<?php
namespace App;
class Base { public function run() {} }
class Mid extends Base { public function go() { $this->run(); } }
class Leaf extends Mid { public function run() {} }
class Sibling extends Base { public function run() {} }`,
    });
    expect(edge(db, 'App\\Mid::go', 'App\\Base::run')).toBeTruthy();
    expect(edge(db, 'App\\Mid::go', 'App\\Leaf::run')?.confidence).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
    expect(edge(db, 'App\\Mid::go', 'App\\Sibling::run')).toBeFalsy();
  });

  test('a method the base never declares still reaches the classes that do', async () => {
    // WordPress's abstract ftp_base calls $this->_exec(), implemented only by
    // ftp_sockets and ftp_pure. The call has no single answer, but it has
    // exactly two, and both are known.
    const { db } = await build({
      'base.php': `<?php class ftp_base { public function quit() { $this->_exec('QUIT'); } }`,
      'sockets.php': `<?php class ftp_sockets extends ftp_base { public function _exec($cmd) {} }`,
      'pure.php': `<?php class ftp_pure extends ftp_base { public function _exec($cmd) {} }`,
    });
    expect(edge(db, 'ftp_base::quit', 'ftp_sockets::_exec')?.confidence).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
    expect(edge(db, 'ftp_base::quit', 'ftp_pure::_exec')?.confidence).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
  });

  test('a call made inside the override itself is not doubled', async () => {
    const { db } = await build(CONTROLLERS);
    // ExampleController's own `$this->routes()` is a direct call, and nothing
    // descends from it to dispatch into.
    const e = edge(
      db,
      'App\\REST\\ExampleController::register_routes',
      'App\\REST\\ExampleController::routes',
    );
    expect(e!.confidence).toBeGreaterThanOrEqual(0.9);
    expect(JSON.parse(e!.meta).dispatch).toBeUndefined();
  });

  test('this.m() in TypeScript and self.m() in Python dispatch the same way', async () => {
    const { db } = await build({
      'src/base.ts': `export abstract class Job { start() { this.run(); } abstract run(): void; }`,
      'src/mail.ts': `import { Job } from './base.ts';\nexport class MailJob extends Job { run() {} }`,
      'py/base.py': `class Task:\n    def start(self):\n        self.run()\n    def run(self):\n        pass\n`,
      'py/mail.py': `from .base import Task\n\nclass MailTask(Task):\n    def run(self):\n        pass\n`,
    });
    expect(edge(db, 'Job.start', 'MailJob.run')?.confidence).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
    const py = db.db
      .query<{ c: number }, []>(
        `SELECT count(*) c FROM edges e
      JOIN symbols s ON s.id=e.src JOIN symbols d ON d.id=e.dst
      WHERE s.name='start' AND d.name='run' AND d.qname LIKE '%MailTask%'
        AND json_extract(e.meta,'$.dispatch')='override'`,
      )
      .get();
    expect(py!.c).toBe(1);
  });
});

describe('the hierarchy dispatch walks', () => {
  test('a base class named without a use statement is the one in the same namespace', async () => {
    // The plugin-skeleton layout: Post_Types\Base and Taxonomies\Base, each
    // extended by a sibling file that names it `Base` and imports nothing. The
    // bare name used to land on whichever Base the ambiguous rung met first.
    const { db } = await build({
      'inc/post-types/class-base.php': `<?php
namespace Plugin\\Post_Types;
abstract class Base { public function __construct() { $this->setup_hooks(); } protected function setup_hooks() {} }`,
      'inc/post-types/class-example.php': `<?php
namespace Plugin\\Post_Types;
class Example extends Base { protected function setup_hooks() {} }`,
      'inc/taxonomies/class-base.php': `<?php
namespace Plugin\\Taxonomies;
abstract class Base { public function __construct() { $this->setup_hooks(); } protected function setup_hooks() {} }`,
      'inc/taxonomies/class-genre.php': `<?php
namespace Plugin\\Taxonomies;
use Plugin\\Post_Types\\Example;
class Genre extends Base implements Shape { protected function setup_hooks() {} }
interface Shape {}`,
    });
    expect(edge(db, 'Plugin\\Post_Types\\Example', 'Plugin\\Post_Types\\Base', 'extends')!.confidence).toBe(
      1,
    );
    expect(edge(db, 'Plugin\\Taxonomies\\Genre', 'Plugin\\Taxonomies\\Base', 'extends')!.confidence).toBe(1);
    expect(edge(db, 'Plugin\\Taxonomies\\Genre', 'Plugin\\Taxonomies\\Shape', 'implements')).toBeTruthy();
    expect(
      edge(db, 'Plugin\\Post_Types\\Base::__construct', 'Plugin\\Post_Types\\Example::setup_hooks')
        ?.confidence,
    ).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
    expect(
      edge(db, 'Plugin\\Post_Types\\Base::__construct', 'Plugin\\Taxonomies\\Genre::setup_hooks'),
    ).toBeFalsy();
  });

  test('a parent the resolver only guessed at is not dispatched through', async () => {
    const files = {
      'a.php': `<?php class Base { public function go() { $this->run(); } public function run() {} }`,
      'b.php': `<?php class Base { public function go() { $this->run(); } public function run() {} }`,
      'c.php': `<?php class Child extends Base { public function run() {} }`,
    };
    const { db, root, registry } = await build(files);
    // Which Base Child extends is a coin toss, and says so at 0.25.
    const parent = db.db
      .query<{ confidence: number }, []>(
        `SELECT confidence FROM refs WHERE role = 'extends' AND name = 'Base'`,
      )
      .get();
    expect(parent!.confidence).toBeLessThanOrEqual(0.25);
    const dispatched = () =>
      db.db.query(`SELECT count(*) c FROM edges WHERE json_extract(meta,'$.dispatch')='override'`).get();
    expect(dispatched()).toEqual({ c: 0 });

    // A scoped relink of both bases keeps Child's guess from the last run, and
    // builds the hierarchy from it. Both candidates call $this->run(), so
    // whichever one was picked would dispatch.
    write(root, { 'a.php': `${files['a.php']}\n// edit`, 'b.php': `${files['b.php']}\n// edit` });
    const rerun = await index({ root, db, registry });
    resolve({
      db,
      files: rerun.changedPaths,
      ...(rerun.resolutionChanges ? { changes: rerun.resolutionChanges } : {}),
    });
    expect(db.db.query(`SELECT confidence FROM refs WHERE role = 'extends'`).get()).toEqual(parent);
    expect(dispatched()).toEqual({ c: 0 });
  });
});

describe('what dispatch must not claim', () => {
  test('a private method is called on the class that declares it, never an override', async () => {
    const { db } = await build({
      'a.php': `<?php
namespace App;
class Base { public function go() { $this->run(); static::helper(); } private function run() {} private static function helper() {} }
class Child extends Base { public function run() {} public static function helper() {} }`,
    });
    expect(edge(db, 'App\\Base::go', 'App\\Base::run')!.confidence).toBeGreaterThanOrEqual(0.9);
    expect(edge(db, 'App\\Base::go', 'App\\Child::run')).toBeFalsy();
    // `static::` is late-bound: PHP looks the name up on the runtime class and
    // calls Child's public helper, private base declaration or not.
    expect(edge(db, 'App\\Base::go', 'App\\Child::helper')?.confidence).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
  });

  test('a private method binds only in the class that declares it', async () => {
    // B's $this->run() cannot see A's private run, so PHP looks it up on the
    // object and runs C's public one.
    const { db } = await build({
      'a.php': `<?php
namespace App;
class A { private function run() {} }
class B extends A { public function go() { $this->run(); } }
class C extends B { public function run() {} }`,
    });
    expect(edge(db, 'App\\B::go', 'App\\C::run')?.confidence).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
  });

  test('TypeScript #private and Python __private names never dispatch', async () => {
    const { db } = await build({
      'src/base.ts': `export class Job { start() { this.#run(); this.go(); } #run() {} go() {} }`,
      'src/mail.ts': `import { Job } from './base.ts';\nexport class MailJob extends Job { #run() {} go() {} }`,
      'py/base.py': `class Task:\n    def start(self):\n        self.__run()\n        self.go()\n    def __run(self):\n        pass\n    def go(self):\n        pass\n`,
      'py/mail.py': `from .base import Task\n\nclass MailTask(Task):\n    def __run(self):\n        pass\n    def go(self):\n        pass\n`,
    });
    const dispatched = db.db
      .query<{ name: string; lang: string }, []>(
        `SELECT d.name, d.lang FROM edges e
      JOIN symbols d ON d.id = e.dst WHERE json_extract(e.meta,'$.dispatch')='override' ORDER BY d.lang, d.name`,
      )
      .all();
    expect(dispatched.map((row) => row.name)).toEqual(['go', 'go']);
  });

  test('moving a class to an aliased parent moves its dispatch edges under a scoped relink', async () => {
    const snapshot = (db: GraphDb) =>
      db.db
        .query<{ s: string }, []>(
          `SELECT COALESCE(group_concat(x, char(10)), '') s FROM (
           SELECT a.qname||' -'||e.type||'-> '||b.qname||' @'||e.confidence AS x
             FROM edges e JOIN symbols a ON a.id = e.src JOIN symbols b ON b.id = e.dst
            ORDER BY x)`,
        )
        .get()!.s;
    const tree = {
      'a.php': `<?php namespace Lib; class A { public function go() { $this->run(); } public function run() {} }`,
      'b.php': `<?php namespace Lib; class B { public function go() { $this->run(); } public function run() {} }`,
      'c.php': `<?php namespace App; use Lib\\A as OldBase; use Lib\\B as NewBase; class C extends OldBase { public function run() {} }`,
    };
    const moved = {
      'c.php': `<?php namespace App; use Lib\\A as OldBase; use Lib\\B as NewBase; class C extends NewBase { public function run() {} }`,
    };
    const incremental = await build(tree);
    write(incremental.root, moved);
    const rerun = await index({ root: incremental.root, db: incremental.db, registry: incremental.registry });
    resolve({
      db: incremental.db,
      files: rerun.changedPaths,
      ...(rerun.resolutionChanges ? { changes: rerun.resolutionChanges } : {}),
    });
    const scratch = await build({ ...tree, ...moved });
    expect(snapshot(incremental.db)).toBe(snapshot(scratch.db));
    expect(edge(incremental.db, 'Lib\\B::go', 'App\\C::run')?.confidence).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
  });

  test('moving a class to another parent moves its dispatch edges under a scoped relink', async () => {
    const snapshot = (db: GraphDb) =>
      db.db
        .query<{ s: string }, []>(
          `SELECT COALESCE(group_concat(x, char(10)), '') s FROM (
           SELECT a.qname||' -'||e.type||'-> '||b.qname||' @'||e.confidence AS x
             FROM edges e JOIN symbols a ON a.id = e.src JOIN symbols b ON b.id = e.dst
            ORDER BY x)`,
        )
        .get()!.s;
    const tree = {
      'a.php': `<?php namespace App; class A { public function go() { $this->run(); } public function run() {} }`,
      'b.php': `<?php namespace App; class B { public function go() { $this->run(); } public function run() {} }`,
      'top.php': `<?php namespace App; class Top { public function go() { $this->run(); } public function run() {} }`,
      'mid.php': `<?php namespace App; class Mid extends Top {}`,
      'c.php': `<?php namespace App; class C extends A { public function run() {} }`,
    };
    const moved = { 'c.php': `<?php namespace App; class C extends B { public function run() {} }` };
    const moved2 = { 'c.php': `<?php namespace App; class C extends Mid { public function run() {} }` };

    const incremental = await build(tree);
    expect(edge(incremental.db, 'App\\A::go', 'App\\C::run')).toBeTruthy();
    for (const step of [moved, moved2]) {
      write(incremental.root, step);
      const rerun = await index({
        root: incremental.root,
        db: incremental.db,
        registry: incremental.registry,
      });
      resolve({
        db: incremental.db,
        files: rerun.changedPaths,
        ...(rerun.resolutionChanges ? { changes: rerun.resolutionChanges } : {}),
      });
      const scratch = await build({ ...tree, ...step });
      expect(snapshot(incremental.db)).toBe(snapshot(scratch.db));
    }
    expect(edge(incremental.db, 'App\\Top::go', 'App\\C::run')?.confidence).toBe(
      OVERRIDE_DISPATCH_CONFIDENCE,
    );
    expect(edge(incremental.db, 'App\\A::go', 'App\\C::run')).toBeFalsy();
    expect(edge(incremental.db, 'App\\B::go', 'App\\C::run')).toBeFalsy();
  });
});

describe('construction runs the constructor', () => {
  test('new X() calls the constructor X declares or inherits', async () => {
    const { db } = await build({
      ...CONTROLLERS,
      'inc/Own.php': `<?php namespace App; class Own { public function __construct() {} }`,
      'inc/Make.php': `<?php
namespace App;
use App\\REST\\ExampleController;
class Make { public function run(): void { new ExampleController(); new Own(); } }`,
    });
    const own = edge(db, 'App\\Make::run', 'App\\Own::__construct');
    expect(own!.confidence).toBeGreaterThanOrEqual(0.9);
    expect(JSON.parse(own!.meta).call_sites[0].path).toBe('inc/Make.php');
    // ExampleController declares no constructor; the abstract base's runs.
    expect(
      edge(db, 'App\\Make::run', 'App\\Framework\\AbstractController::__construct')!.confidence,
    ).toBeGreaterThanOrEqual(0.9);
    expect(edge(db, 'App\\Make::run', 'App\\REST\\ExampleController', 'constructs')).toBeTruthy();
  });

  test('TypeScript constructors and Python __init__ are reached the same way', async () => {
    const { db } = await build({
      'src/base.ts': `export class Job { constructor() { this.run(); } run() {} }`,
      'src/mail.ts': `import { Job } from './base.ts';\nexport class MailJob extends Job { run() {} }\nexport function make() { return new MailJob(); }`,
      'py/base.py': `class Task:\n    def __init__(self):\n        self.run()\n    def run(self):\n        pass\n`,
      'py/mail.py': `from .base import Task\n\nclass MailTask(Task):\n    def run(self):\n        pass\n\ndef make():\n    return MailTask()\n`,
    });
    expect(edge(db, 'make', 'Job.constructor')).toBeTruthy();
    const py = db.db
      .query<{ c: number }, []>(
        `SELECT count(*) c FROM edges e
      JOIN symbols s ON s.id=e.src JOIN symbols d ON d.id=e.dst
      WHERE s.name='make' AND s.lang='python' AND d.qname='Task.__init__' AND e.type='calls'`,
      )
      .get();
    expect(py!.c).toBe(1);
  });

  test("a trait's constructor runs ahead of the parent's, and an interface's never does", async () => {
    const { db } = await build({
      'a.php': `<?php
namespace App;
interface Shape { public function __construct(); }
trait Boots { public function __construct() {} }
class B { public function __construct() {} }
class C extends B implements Shape { use Boots; }
class D extends B implements Shape {}
class Make { public function run() { new C(); new D(); } }`,
    });
    const reached = db.db
      .query<{ qname: string }, []>(
        `SELECT d.qname FROM edges e
      JOIN symbols s ON s.id=e.src JOIN symbols d ON d.id=e.dst
      WHERE s.qname='App\\Make::run' AND e.type='calls' ORDER BY d.qname`,
      )
      .all()
      .map((row) => row.qname);
    expect(reached).toEqual(['App\\B::__construct', 'App\\Boots::__construct']);
  });

  test('a constructor inherited from one of several Python bases is not guessed', async () => {
    const { db } = await build({
      'py/m.py': `class Base:\n    def __init__(self):\n        pass\n\nclass Left(Base):\n    pass\n\nclass Right:\n    def __init__(self):\n        pass\n\nclass Child(Left, Right):\n    pass\n\nclass Only(Left):\n    pass\n\ndef make():\n    Child()\n    Only()\n`,
    });
    const reached = db.db
      .query<{ qname: string }, []>(
        `SELECT d.qname FROM edges e
      JOIN symbols s ON s.id=e.src JOIN symbols d ON d.id=e.dst
      WHERE s.name='make' AND e.type='calls' AND d.name='__init__'`,
      )
      .all()
      .map((row) => row.qname);
    // Child's MRO runs Base.__init__ through Left, not Right's nearer one; the
    // single-chain Only is unambiguous.
    expect(reached).toEqual(['Base.__init__']);
  });

  test('the trace from the bootstrap reaches the override through loader, constructor and dispatch', async () => {
    const { db } = await build({
      ...CONTROLLERS,
      'inc/Loader.php': `<?php
namespace App;
class Loader {
  const MODULES = [ REST\\ExampleController::class, REST\\OtherController::class ];
  public function load(): void { foreach ( self::MODULES as $class_name ) { new $class_name(); } }
}`,
      'inc/Main.php': `<?php
namespace App;
class Main { public function init(): void { $loader = new Loader(); $loader->load(); } }`,
    });
    const reached = trace(db, lookup(db, 'App\\Main::init')!).items.map((item) => item.qname);
    expect(reached).toContain('App\\Framework\\AbstractController::__construct');
    expect(reached).toContain('App\\REST\\ExampleController::register_routes');
    expect(reached).toContain('App\\REST\\OtherController::register_routes');
  });

  test('adding a constructor to a class relinks the code that constructs it', async () => {
    const snapshot = (db: GraphDb) =>
      db.db
        .query<{ s: string }, []>(
          `SELECT COALESCE(group_concat(x, char(10)), '') s FROM (
           SELECT a.qname||' -'||e.type||'-> '||b.qname||' @'||e.confidence AS x
             FROM edges e JOIN symbols a ON a.id = e.src JOIN symbols b ON b.id = e.dst
            ORDER BY x)`,
        )
        .get()!.s;
    const tree = {
      'base.php': `<?php namespace App; class Base { public function x() {} }`,
      'child.php': `<?php namespace App; class Child extends Base {}`,
      'use.php': `<?php namespace App; class User { public function make() { return new Child(); } }`,
    };
    const added = {
      'base.php': `<?php namespace App; class Base { public function __construct() {} public function x() {} }`,
    };
    const incremental = await build(tree);
    for (const step of [added, tree]) {
      write(incremental.root, { 'base.php': step['base.php'] });
      const rerun = await index({
        root: incremental.root,
        db: incremental.db,
        registry: incremental.registry,
      });
      resolve({
        db: incremental.db,
        files: rerun.changedPaths,
        ...(rerun.resolutionChanges ? { changes: rerun.resolutionChanges } : {}),
      });
      const scratch = await build({ ...tree, 'base.php': step['base.php'] });
      expect(snapshot(incremental.db)).toBe(snapshot(scratch.db));
      if (step === added)
        expect(snapshot(incremental.db)).toContain('App\\User::make -calls-> App\\Base::__construct');
    }
  });
});

describe('consumers see the override edges', () => {
  test('refs --callers, trace and impact all reach through the base class', async () => {
    const { db } = await build(CONTROLLERS);
    const override = id(db, 'App\\REST\\ExampleController::register_routes');
    const base = id(db, 'App\\Framework\\AbstractController::__construct');

    // The audit's empty `sgr refs ExampleController::register_routes --callers`.
    const incoming = callers(db, override);
    const caller = incoming.items.find((item) => item.id === base);
    expect(caller).toBeTruthy();
    expect(caller!.confidence).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
    expect(caller!.dispatch).toBe('override');
    // A direct caller says nothing about dispatch.
    const direct = callers(db, id(db, 'App\\REST\\ExampleController::routes')).items[0]!;
    expect(direct.dispatch).toBeUndefined();

    // Stricter than the dispatch tier drops it, like any other lower-tier edge.
    expect(callers(db, override, { minConfidence: 0.8 }).items.some((item) => item.id === base)).toBe(false);

    // Down from the constructor, through the override, into what it calls.
    const down = trace(db, base).items.map((item) => item.qname);
    expect(down).toContain('App\\REST\\ExampleController::register_routes');
    expect(down).toContain('App\\REST\\ExampleController::routes');

    expect(impactOf(db, override).items.map((item) => item.qname)).toContain(
      'App\\Framework\\AbstractController::__construct',
    );
  });
});

describe('the loader idiom', () => {
  test('a constant list of X::class entries constructed in a loop reaches each class', async () => {
    const { db } = await build({
      ...CONTROLLERS,
      'inc/Loader.php': `<?php
namespace App;
use App\\REST\\ExampleController;
use App\\REST\\OtherController;
class Loader {
  const MODULES = [ ExampleController::class, OtherController::class ];
  public function load(): void {
    foreach ( self::MODULES as $class_name ) {
      new $class_name();
    }
  }
}`,
      'inc/Main.php': `<?php
namespace App;
class Main { public function init(): void { $loader = new Loader(); $loader->load(); } }`,
    });
    expect(edge(db, 'App\\Loader::load', 'App\\REST\\ExampleController', 'constructs')).toBeTruthy();
    expect(edge(db, 'App\\Loader::load', 'App\\REST\\OtherController', 'constructs')).toBeTruthy();
    const reached = trace(db, lookup(db, 'App\\Main::init')!).items.map((item) => item.qname);
    expect(reached).toContain('App\\REST\\ExampleController');
    expect(reached).toContain('App\\REST\\OtherController');
  });

  test('a static call on the loop variable reaches each listed class', async () => {
    const { db } = await build({
      'inc/A.php': `<?php namespace App; class A { public static function instance() {} }`,
      'inc/B.php': `<?php namespace App; class B { public static function instance() {} }`,
      'inc/Plugin.php': `<?php
namespace App;
class Plugin {
  private const SERVICES = [ A::class, \\App\\B::class ];
  public function boot(): void {
    foreach ( static::SERVICES as $key => $service ) { $service::instance(); }
  }
}`,
    });
    expect(edge(db, 'App\\Plugin::boot', 'App\\A::instance')!.confidence).toBeGreaterThanOrEqual(0.8);
    expect(edge(db, 'App\\Plugin::boot', 'App\\B::instance')!.confidence).toBeGreaterThanOrEqual(0.8);
  });
});

describe('a static:: list a subclass redeclares', () => {
  const snapshot = (db: GraphDb) =>
    db.db
      .query<{ s: string }, []>(
        `SELECT COALESCE(group_concat(x, char(10)), '') s FROM (
         SELECT a.qname||' -'||e.type||'-> '||b.qname||' @'||e.confidence AS x
           FROM edges e JOIN symbols a ON a.id = e.src JOIN symbols b ON b.id = e.dst
          ORDER BY x)`,
      )
      .get()!.s;
  const TREE = {
    'inc/Mods.php': `<?php
namespace App;
class A { public function __construct() {} }
class B { public function __construct() {} }
class C {}`,
    'inc/Base.php': `<?php
namespace App;
abstract class Base {
  const MODULES = [ A::class ];
  public function boot(): void { foreach ( static::MODULES as $c ) { new $c(); } }
}`,
    'inc/Child.php': `<?php
namespace App\\Sub;
use App\\Base;
use App\\B;
class Child extends Base { const MODULES = [ B::class, \\App\\C::class ]; }`,
  };

  test("the loop constructs the subclass's classes too, at the dispatch tier", async () => {
    const { db } = await build(TREE);
    // The declaring class's own list, as before.
    expect(edge(db, 'App\\Base::boot', 'App\\A', 'constructs')!.confidence).toBeGreaterThanOrEqual(0.8);
    const b = edge(db, 'App\\Base::boot', 'App\\B', 'constructs')!;
    expect(b.confidence).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
    expect(JSON.parse(b.meta).dispatch).toBe('override');
    expect(edge(db, 'App\\Base::boot', 'App\\C', 'constructs')!.confidence).toBe(
      OVERRIDE_DISPATCH_CONFIDENCE,
    );
    // And runs the constructor that construction runs.
    expect(edge(db, 'App\\Base::boot', 'App\\B::__construct')!.confidence).toBe(OVERRIDE_DISPATCH_CONFIDENCE);
    // The subclass lists them; it does not construct them.
    expect(edge(db, 'App\\Sub\\Child', 'App\\B', 'constructs')).toBeFalsy();
  });

  test("self:: is the declaring class's list only", async () => {
    const { db } = await build({
      ...TREE,
      'inc/Base.php': TREE['inc/Base.php'].replace('static::', 'self::'),
    });
    expect(edge(db, 'App\\Base::boot', 'App\\A', 'constructs')).toBeTruthy();
    expect(edge(db, 'App\\Base::boot', 'App\\B', 'constructs')).toBeFalsy();
  });

  test('editing the subclass list relinks the loop like a fresh index', async () => {
    const edited = {
      'inc/Child.php': TREE['inc/Child.php'].replace('B::class, ', ''),
    };
    const incremental = await build(TREE);
    write(incremental.root, edited);
    const rerun = await index({ root: incremental.root, db: incremental.db, registry: incremental.registry });
    resolve({
      db: incremental.db,
      files: rerun.changedPaths,
      ...(rerun.resolutionChanges ? { changes: rerun.resolutionChanges } : {}),
    });
    const scratch = await build({ ...TREE, ...edited });
    expect(snapshot(incremental.db)).toBe(snapshot(scratch.db));
    expect(edge(incremental.db, 'App\\Base::boot', 'App\\B', 'constructs')).toBeFalsy();
    expect(edge(incremental.db, 'App\\Base::boot', 'App\\C', 'constructs')).toBeTruthy();
  });
});

describe('incremental relink', () => {
  test('a return type an earlier run only guessed at types nothing', async () => {
    const files = {
      'one.php': `<?php namespace One; class Uri { public function host() {} }`,
      'two.php': `<?php namespace Two; class Uri { public function host() {} }`,
      'request.php': `<?php class Request {\n/** @return Uri */\npublic function uri() {} }`,
      'client.php': `<?php class Client { public function send(Request $request) { $request->uri()->host(); } }`,
    };
    const { db, root, registry } = await build(files);
    const host = () => db.db.query(`SELECT confidence FROM refs WHERE role = 'call' AND name = 'host'`).get();
    expect(host()).toEqual({ confidence: 0.25 });

    write(root, { 'client.php': `${files['client.php']}\n// edit` });
    const rerun = await index({ root, db, registry });
    resolve({
      db,
      files: rerun.changedPaths,
      ...(rerun.resolutionChanges ? { changes: rerun.resolutionChanges } : {}),
    });
    expect(host()).toEqual({ confidence: 0.25 });
  });

  test('adding an override in a new file lands on the same graph as a fresh index', async () => {
    const snapshot = (db: GraphDb) =>
      db.db
        .query<{ s: string }, []>(
          `SELECT COALESCE(group_concat(x, char(10)), '') s FROM (
           SELECT a.qname||' -'||e.type||'-> '||b.qname||' @'||e.confidence AS x
             FROM edges e JOIN symbols a ON a.id = e.src JOIN symbols b ON b.id = e.dst
            ORDER BY x)`,
        )
        .get()!.s;
    const added = {
      'inc/REST/LateController.php': `<?php
namespace App\\REST;
use App\\Framework\\AbstractController;
class LateController extends AbstractController { public function register_routes(): void {} }`,
    };

    const incremental = await build(CONTROLLERS);
    write(incremental.root, added);
    const rerun = await index({ root: incremental.root, db: incremental.db, registry: incremental.registry });
    resolve({
      db: incremental.db,
      files: rerun.changedPaths,
      ...(rerun.resolutionChanges ? { changes: rerun.resolutionChanges } : {}),
    });

    const scratch = await build({ ...CONTROLLERS, ...added });
    expect(snapshot(incremental.db)).toBe(snapshot(scratch.db));
    expect(snapshot(scratch.db)).toContain(
      `App\\Framework\\AbstractController::__construct -calls-> App\\REST\\LateController::register_routes @${OVERRIDE_DISPATCH_CONFIDENCE}`,
    );
  });
});
