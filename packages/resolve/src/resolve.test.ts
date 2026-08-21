import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';

import { resolve } from './index.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build(files: Record<string, string>, options: { configured?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-resolve-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const registry = buildRegistry();
  const db = GraphDb.open({ path: ':memory:', root });
  await index({ root, db, registry });
  // Most cases here test resolution in isolation. `configured` adds what the CLI
  // passes: the repository's own module map, read by the packs.
  const report = resolve({
    db,
    ...(options.configured ? { moduleMap: await registry.moduleMap(root) } : {}),
  });
  return { db, root, report };
}

const edge = (db: GraphDb, from: string, to: string, type = 'calls') =>
  db.db
    .query<{ confidence: number; weight: number; meta: string }, [string, string, string]>(
      `SELECT e.confidence, e.weight, e.meta FROM edges e
        JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst
        WHERE s.qname = ? AND d.qname = ? AND e.type = ?`,
    )
    .get(from, to, type);

const ref = (db: GraphDb, name: string) =>
  db.db
    .query<{ confidence: number; resolved_symbol: string | null; meta: string }, [string]>(
      `SELECT confidence, resolved_symbol, meta FROM refs WHERE name = ? LIMIT 1`,
    )
    .get(name);

describe('scope-aware resolution', () => {
  test('a use statement resolves a bare name to the imported class', async () => {
    // The case prototype cannot do at all: it has no PSR-4 and no scope, so
    // `use App\Models\User;` never resolves.
    const { db } = await build({
      'src/User.php': `<?php namespace App\\Models; class User { public function save() {} }`,
      'src/Repo.php': `<?php
namespace App\\Data;
use App\\Models\\User;
class Repo { public function make(): void { $u = new User(); } }
`,
    });
    const e = edge(db, 'App\\Data\\Repo::make', 'App\\Models\\User', 'constructs');
    expect(e).toBeTruthy();
    expect(e!.confidence).toBeGreaterThanOrEqual(0.95);
  });

  test('an aliased import resolves through the alias, not the original name', async () => {
    const { db } = await build({
      'a.php': `<?php namespace App; class Mailer { public function send() {} }`,
      'b.php': `<?php
namespace Other;
use App\\Mailer as Post;
class C { public function f() { $m = new Post(); } }
`,
    });
    expect(edge(db, 'Other\\C::f', 'App\\Mailer', 'constructs')).toBeTruthy();
  });

  test('two same-named classes in different namespaces do not cross-link', async () => {
    // Name-based resolution links these wrongly; scope-based must not.
    const { db } = await build({
      'a.php': `<?php namespace A; class Service { public function run() {} }`,
      'b.php': `<?php namespace B; class Service { public function run() {} }`,
      'c.php': `<?php
namespace App;
use B\\Service;
class C { public function f(Service $s) { $s->run(); } }
`,
    });
    expect(edge(db, 'App\\C::f', 'B\\Service::run')).toBeTruthy();
    expect(edge(db, 'App\\C::f', 'A\\Service::run')).toBeFalsy();
  });

  test('$this resolves to the enclosing class', async () => {
    const { db } = await build({
      'a.php': `<?php
namespace App;
class C {
  public function outer() { $this->inner(); }
  private function inner() {}
}`,
    });
    const e = edge(db, 'App\\C::outer', 'App\\C::inner');
    expect(e).toBeTruthy();
    expect(e!.confidence).toBeGreaterThanOrEqual(0.9);
  });

  test('self:: resolves to the enclosing class', async () => {
    const { db } = await build({
      'a.php': `<?php namespace App; class C { static function make() { return self::build(); } static function build() {} }`,
    });
    expect(edge(db, 'App\\C::make', 'App\\C::build')).toBeTruthy();
  });

  test('a typed parameter resolves method calls on it', async () => {
    const { db } = await build({
      'a.php': `<?php namespace App; class Mailer { public function send() {} }`,
      'b.php': `<?php
namespace App;
class Job { public function run(Mailer $m) { $m->send(); } }`,
    });
    expect(edge(db, 'App\\Job::run', 'App\\Mailer::send')).toBeTruthy();
  });

  test('inherited methods resolve through the class hierarchy', async () => {
    const { db } = await build({
      'a.php': `<?php namespace App; class Base { public function shared() {} }`,
      'b.php': `<?php namespace App; class Child extends Base {}`,
      'c.php': `<?php
namespace App;
class Caller { public function go(Child $c) { $c->shared(); } }`,
    });
    const e = edge(db, 'App\\Caller::go', 'App\\Base::shared');
    expect(e).toBeTruthy();
    expect(e!.confidence).toBeGreaterThan(0.8);
  });

  test('extends produces an edge between the classes', async () => {
    const { db } = await build({
      'a.php': `<?php namespace App; class Base {}`,
      'b.php': `<?php namespace App; class Child extends Base {}`,
    });
    // Regression: emitting this ref outside the class scope attaches it to a
    // scope no symbol owns, and every inheritance edge silently disappears.
    expect(edge(db, 'App\\Child', 'App\\Base', 'extends')).toBeTruthy();
  });
});

describe('honesty about uncertainty', () => {
  test('an ambiguous name is low confidence and keeps its candidates', async () => {
    const { db } = await build({
      'a.php': `<?php class A { public function handle() {} }`,
      'b.php': `<?php class B { public function handle() {} }`,
      'c.php': `<?php function go($x) { $x->handle(); }`,
    });
    const r = ref(db, 'handle');
    // Not dropped, not asserted -- recorded with its ambiguity visible.
    expect(r?.resolved_symbol).toBeTruthy();
    expect(r?.confidence).toBeLessThanOrEqual(0.25);
    expect(JSON.parse(r!.meta).ambiguous).toBeGreaterThan(1);
    expect(JSON.parse(r!.meta).candidates.length).toBeGreaterThan(1);
  });

  test('an unresolvable reference is kept, not deleted', async () => {
    const { db } = await build({ 'a.php': `<?php function f() { totally_unknown_fn(); }` });
    const r = ref(db, 'totally_unknown_fn');
    expect(r).toBeTruthy();
    expect(r!.resolved_symbol).toBeNull();
    expect(r!.confidence).toBe(0);
  });

  test('a call to a builtin stays unresolved rather than matching something wrong', async () => {
    const { db } = await build({ 'a.php': `<?php function f() { return sprintf('%s', 1); }` });
    expect(ref(db, 'sprintf')?.resolved_symbol).toBeNull();
  });
});

describe('references into dependencies', () => {
  const externalOf = (db: GraphDb, name: string) => {
    const row = ref(db, name);
    return row ? (JSON.parse(row.meta).external ?? null) : null;
  };

  test('an imported name records the package it came from', async () => {
    // "unknown" and "it lives in pydantic" are different answers, and only one
    // of them tells an agent what to do next.
    const { db } = await build({
      'app.py': `from pydantic import BaseModel

def make():
    return BaseModel()
`,
    });
    expect(externalOf(db, 'BaseModel')).toBe('pydantic');
    expect(ref(db, 'BaseModel')?.resolved_symbol).toBeNull();
  });

  test('a same-named local symbol is not offered for an imported name', async () => {
    // The fallback would happily match the local BaseModel. The import says it
    // cannot be the target, and evidence beats a name collision.
    const { db } = await build({
      'vendorish.py': `class BaseModel:
    def dump(self):
        pass
`,
      'app.py': `from pydantic import BaseModel

def make():
    return BaseModel()
`,
    });
    expect(ref(db, 'BaseModel')?.resolved_symbol).toBeNull();
    expect(externalOf(db, 'BaseModel')).toBe('pydantic');
  });

  test('a relative import that resolves to nothing stays a real gap', async () => {
    // The file it names should have been indexed, so this is the packs being
    // blind -- exactly what must not be excused as "a dependency".
    const { db } = await build({
      'app.py': `from .missing import Helper

def make():
    return Helper()
`,
    });
    expect(externalOf(db, 'Helper')).toBeNull();
  });

  test('an import that does resolve in the repository is not a dependency', async () => {
    const { db } = await build({
      'pkg/models.py': `class User:
    def save(self):
        pass
`,
      'pkg/service.py': `from .models import User

def make():
    return User()
`,
    });
    expect(externalOf(db, 'User')).toBeNull();
    expect(ref(db, 'User')?.resolved_symbol).not.toBeNull();
  });
});

describe('names nothing declares', () => {
  const undeclared = (db: GraphDb, name: string) => {
    const row = ref(db, name);
    return row ? (JSON.parse(row.meta).undeclared ?? false) : null;
  };

  test('a name no file declares is marked, not left as a resolution failure', async () => {
    const { db } = await build({ 'a.php': `<?php function f() { nothing_declares_this(); }` });
    expect(undeclared(db, 'nothing_declares_this')).toBe(true);
  });

  test('a declared name that went unresolved is NOT marked', async () => {
    // Two classes declare `render` and the receiver is untyped, so this lands
    // in the ambiguous tier. The name exists here, so it stays a real gap.
    const { db } = await build({
      'a.php': `<?php
class Widget { public function render() {} }
class Screen { public function render() {} }
function paint($thing) { $thing->render(); }`,
    });
    expect(undeclared(db, 'render')).toBe(false);
  });

  test('declaredness is judged within the language, not across the index', async () => {
    // A Python `speak` says nothing about a PHP call to `speak`.
    const { db } = await build({
      'lib.py': `def speak():\n    pass\n`,
      'a.php': `<?php function f() { speak(); }`,
    });
    const row = db.db
      .query<{ meta: string }, []>(
        `SELECT r.meta FROM refs r JOIN files f ON f.id = r.file_id
          WHERE r.name = 'speak' AND f.lang = 'php'`,
      )
      .get();
    expect(JSON.parse(row!.meta).undeclared).toBe(true);
  });
});

describe('call sites', () => {
  test('repeat calls collapse into one edge carrying every site', async () => {
    const { db } = await build({
      'a.php': `<?php
function target() {}
function caller() { target(); target(); target(); }`,
    });
    const e = edge(db, 'caller', 'target');
    expect(e!.weight).toBe(3);
    const sites = JSON.parse(e!.meta).call_sites;
    // Exact coordinates, so an agent can locate callers without opening a file.
    expect(sites).toHaveLength(3);
    expect(sites[0]).toMatchObject({ path: 'a.php', line: 3 });
  });
});

describe('incremental relink', () => {
  test('changing a file relinks only it and its dependents', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sgr-inc-'));
    dirs.push(root);
    writeFileSync(join(root, 'lib.php'), `<?php namespace App; class Lib { public function go() {} }`);
    writeFileSync(join(root, 'user.php'), `<?php
namespace App;
class User { public function f(Lib $l) { $l->go(); } }`);
    writeFileSync(join(root, 'lonely.php'), `<?php namespace App; class Lonely { public function q() {} }`);

    const db = GraphDb.open({ path: ':memory:', root });
    const registry = buildRegistry();
    await index({ root, db, registry });
    resolve({ db });

    // user.php depends on lib.php, lonely.php depends on nothing.
    const deps = db.db
      .query<{ c: number }, []>(
        `SELECT count(*) c FROM deps d
          JOIN files a ON a.id=d.file_id JOIN files b ON b.id=d.depends_on
          WHERE a.path='user.php' AND b.path='lib.php'`,
      )
      .get();
    expect(deps?.c).toBe(1);

    const scoped = resolve({ db, files: ['lib.php'] });
    // lib.php plus user.php -- never lonely.php, and never the whole repo.
    expect(scoped.filesResolved).toBe(2);
  });

  test('a scoped relink leaves other files edges intact', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sgr-inc2-'));
    dirs.push(root);
    writeFileSync(join(root, 'x.php'), `<?php function xa() {} function xb() { xa(); }`);
    writeFileSync(join(root, 'y.php'), `<?php function ya() {} function yb() { ya(); }`);

    const db = GraphDb.open({ path: ':memory:', root });
    await index({ root, db, registry: buildRegistry() });
    resolve({ db });
    expect(edge(db, 'xb', 'xa')).toBeTruthy();

    resolve({ db, files: ['y.php'] });
    expect(edge(db, 'xb', 'xa')).toBeTruthy();
    expect(edge(db, 'yb', 'ya')).toBeTruthy();
  });
});

describe('convergence', () => {
  test('an incremental relink lands on the same graph as a full one', async () => {
    // The property that makes incrementality safe. Two bugs broke it: deleting
    // the files row on rewrite (which cascaded away inbound deps), and symbol
    // ids that ignored the declaring file (so same-named declarations in two
    // files collapsed and ownership flipped on re-index).
    const root = mkdtempSync(join(tmpdir(), 'sgr-conv-'));
    dirs.push(root);
    writeFileSync(join(root, 'lib.php'), `<?php namespace App; class Lib { public function go() {} }`);
    writeFileSync(join(root, 'a.php'), `<?php
namespace App;
class A { public function f(Lib $l) { $l->go(); $x = function() { return 1; }; } }`);
    writeFileSync(join(root, 'b.php'), `<?php
namespace App;
class B { public function g(Lib $l) { $l->go(); $y = function() { return 2; }; } }`);

    const db = GraphDb.open({ path: ':memory:', root });
    const registry = buildRegistry();
    await index({ root, db, registry });
    resolve({ db });

    const snapshot = () =>
      db.db.query<{ s: string }, []>(
        `SELECT COALESCE(group_concat(src||'>'||dst||':'||type),'') s
           FROM (SELECT src,dst,type FROM edges ORDER BY src,dst,type)`,
      ).get()?.s;
    const full = snapshot();

    writeFileSync(join(root, 'lib.php'), `<?php namespace App; class Lib { public function go() {} }\n// edit`);
    const rerun = await index({ root, db, registry });
    resolve({ db, files: rerun.changedPaths });

    expect(snapshot()).toBe(full);
  });

  test('re-resolving the same index twice lands in the same place', async () => {
    // Inference feeds itself, and for one commit it fed the *next run* too: the
    // types it derived were written into the bindings table, so a second resolve
    // started from an index a fresh one would never have produced. Five
    // references changed tier on WordPress core between two identical runs.
    const { db } = await build({
      'src/flow.php': `<?php
class Int32 { /** @return Int32 */ public function shift() { return $this; } }
class Int64 { /** @return Int64 */ public function shift() { return $this; } }
class Carry {
  /** @param Int64 $start */
  public function twice($start) {
    $carry = $start->shift();
    return $carry->shift();
  }
}
`,
    });

    const snapshot = () =>
      db.db.query<{ s: string }, []>(
        `SELECT COALESCE(group_concat(id||':'||COALESCE(resolved_symbol,'-')||':'||confidence),'') s
           FROM (SELECT id, resolved_symbol, confidence FROM refs ORDER BY id)`,
      ).get()?.s;

    const first = snapshot();
    resolve({ db });
    expect(snapshot()).toBe(first);
    resolve({ db });
    expect(snapshot()).toBe(first);
  });

  test('closures in different files are different symbols', async () => {
    const { db } = await build({
      'a.php': `<?php $f = function() { return 1; };`,
      'b.php': `<?php $g = function() { return 2; };`,
    });
    const ids = db.db
      .query<{ id: string }, []>(`SELECT id FROM symbols WHERE name = '{closure}'`)
      .all()
      .map((r) => r.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('determinism', () => {
  test('resolving twice yields identical edges', async () => {
    const { db } = await build({
      'a.php': `<?php namespace App; class C { function a() { $this->b(); } function b() {} }`,
    });
    const snapshot = () =>
      db.db.query<{ s: string }, []>(`SELECT group_concat(src||'>'||dst||':'||type) s FROM (SELECT * FROM edges ORDER BY src,dst,type)`).get()?.s;
    const before = snapshot();
    resolve({ db });
    expect(snapshot()).toBe(before);
  });
});

describe('a name bound twice in one scope', () => {
  test('two stated types collapse to no type, rather than to the first one', async () => {
    // `DO NOTHING` on the binding insert kept whichever the pack emitted first,
    // so the resolver read a type that holds on one path out of two. One row per
    // (scope, name) is the storage contract; reconciling them is not optional.
    const { db } = await build({
      'src/two.php': `<?php
class Reader { public function read() {} }
class Writer { public function read() {} }
function pick($flag) {
  $tool = new Reader();
  if ($flag) { $tool = new Writer(); }
  return $tool->read();
}
`,
    });

    const binding = db.db
      .query<{ target_qname: string | null }, []>(
        `SELECT target_qname FROM bindings WHERE local_name = '$tool'`,
      )
      .all();
    expect(binding).toHaveLength(1);
    expect(binding[0]?.target_qname).toBeNull();

    // With no knowable type it falls to the name rungs, where two classes
    // declare `read` -- a candidate list, not an answer.
    const call = ref(db, 'read');
    expect(call?.confidence).toBe(0.25);
  });

  test('one stated type and one silence keeps the type', async () => {
    // An untyped parameter later assigned a `new Foo` knows something, and
    // dropping it would throw away the only type in the function.
    const { db } = await build({
      'src/one.php': `<?php
class Reader { public function read() {} }
class Writer { public function read() {} }
function pick($tool) {
  $tool = new Writer();
  return $tool->read();
}
`,
    });

    expect(
      db.db
        .query<{ target_qname: string | null }, []>(
          `SELECT target_qname FROM bindings WHERE local_name = '$tool'`,
        )
        .get()?.target_qname,
    ).toBe('Writer');

    const call = ref(db, 'read');
    expect(call?.confidence).toBe(0.9);
  });
});

describe("what the repository says about its own layout", () => {
  test('a tsconfig path alias is first-party, not a dependency', async () => {
    // `@/lib/util` names no directory in the index, so the file-tree test calls
    // it a dependency and takes the reference off the ladder -- losing a real
    // first-party edge in most modern TypeScript repositories.
    const files = {
      'tsconfig.json': `{
  // Comments and trailing commas are legal here and common.
  "compilerOptions": {
    "baseUrl": ".",
    "paths": { "@/*": ["src/*"], },
  },
}`,
      'src/lib/util.ts': `export function slugify(value: string) { return value; }`,
      'src/app.ts': `import { slugify } from '@/lib/util';\nexport function run() { return slugify('x'); }`,
    };

    const blind = await build(files);
    expect(ref(blind.db, 'slugify')?.resolved_symbol).toBeNull();
    expect(JSON.parse(ref(blind.db, 'slugify')!.meta).external).toBe('@/lib/util');

    const { db } = await build(files, { configured: true });
    const call = ref(db, 'slugify');
    expect(call?.confidence).toBe(0.95);
    expect(edge(db, 'run', 'slugify')).toBeDefined();
  });

  test('a psr-4 namespace is first-party even though it names no directory', async () => {
    const { db } = await build({
      'composer.json': `{"autoload": {"psr-4": {"App\\\\": "src/"}}}`,
      'src/Models/User.php': `<?php\nnamespace App\\Models;\nclass User { public function save() {} }`,
      'src/run.php': `<?php\nnamespace App;\nuse App\\Models\\User;\nfunction go() { $u = new User(); $u->save(); }`,
    }, { configured: true });

    expect(ref(db, 'save')?.confidence).toBe(0.9);
    expect(edge(db, 'App\\go', 'App\\Models\\User::save')).toBeDefined();
  });

  test('a first-party module that re-exports from a dependency answers with the dependency', async () => {
    // fastapi's own `fastapi/testclient.py` is one line:
    // `from starlette.testclient import TestClient`. Every test says the import
    // is first-party, and the definition is still in starlette -- so the honest
    // answer is "starlette", not "unknown".
    const { db } = await build({
      'app/client.py': `from starlette.testclient import TestClient\n`,
      'app/main.py': `from app.client import TestClient\n\n\ndef check():\n    return TestClient()\n`,
    });

    const call = ref(db, 'TestClient');
    expect(call?.resolved_symbol).toBeNull();
    expect(JSON.parse(call!.meta).external).toBe('starlette.testclient');
  });

  test('a relative re-export is followed the same way', async () => {
    const { db } = await build({
      'pkg/client.py': `from requests import Session\n`,
      'pkg/main.py': `from .client import Session\n\n\ndef go():\n    return Session()\n`,
    });

    expect(JSON.parse(ref(db, 'Session')!.meta).external).toBe('requests');
  });
});

describe('declarations in the enclosing scope', () => {
  test('a local shadows the same name declared elsewhere in the file', async () => {
    // widgets/media.js declares `ModelConstructor` as a `var` in three separate
    // functions, and `new ModelConstructor( attrs )` sits 44 lines below one of
    // them. Nothing binds it -- it is a declaration, not an import -- so the
    // ladder fell through to the file-wide rungs and three candidates became a
    // candidate list.
    const { db } = await build({
      'src/widgets.js': `export function addWidget(attrs) {
  var ModelConstructor = pickModel(attrs);
  return new ModelConstructor(attrs);
}

export function addControl(attrs) {
  var ModelConstructor = pickControl(attrs);
  return ModelConstructor;
}
`,
    });

    const call = db.db
      .query<{ confidence: number; line: number }, []>(
        `SELECT r.confidence, s.line_start AS line
           FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
          WHERE r.name = 'ModelConstructor' AND r.role = 'new'`,
      )
      .get();
    expect(call?.confidence).toBe(0.92);
    // The one in its own function, not the one six lines further down.
    expect(call?.line).toBe(2);
  });

  test('a method is never what a bare call in scope means', async () => {
    // The scope chain of a method body includes its class, so without this the
    // rung would answer `count($items)` with the enclosing class's own method --
    // which is not what PHP does with a bare call.
    const { db } = await build({
      'src/counter.php': `<?php
class Counter {
  public function count() { return 0; }
  public function total($items) { return count($items); }
}
`,
    });

    // Recorded as a candidate at 0.25, which is not an answer.
    expect(ref(db, 'count')?.confidence).toBe(0.25);
  });
});

describe('an index built by an older build', () => {
  test('unchanged files are reparsed when the extractors change', async () => {
    // Every file in a repository is "unchanged" after upgrading saguri, so an
    // index built by the previous build survives silently and every number it
    // reports is the old code's. This is what makes that impossible.
    const root = mkdtempSync(join(tmpdir(), 'sgr-stale-'));
    dirs.push(root);
    writeFileSync(join(root, 'a.php'), `<?php function go() { helper(); }`);

    const db = GraphDb.open({ path: ':memory:', root });
    const registry = buildRegistry();
    expect((await index({ root, db, registry })).parsed).toBe(1);

    // Same content, same extractors: nothing to do.
    const again = await index({ root, db, registry });
    expect(again.parsed).toBe(0);
    expect(again.unchanged).toBe(1);
    expect(again.extractorsChanged).toBe(false);

    // A pack whose extractor differs invalidates every file it claims.
    db.setMeta('extractor_signature', 'a-previous-build');
    const upgraded = await index({ root, db, registry });
    expect(upgraded.extractorsChanged).toBe(true);
    expect(upgraded.parsed).toBe(1);
    expect(upgraded.unchanged).toBe(0);
  });
});

describe('names the language defines', () => {
  test('a builtin is not answered with a candidate list', async () => {
    // The largest single group in the ambiguous tier on WordPress core:
    // `substr($s, 0, 3)` was being answered with sodium_compat's
    // `ParagonIE_Sodium_Core_Util::substr`, 2,340 times. The packs had always
    // declared substr a builtin; the resolver consulted that list only to
    // classify what it had already failed to resolve.
    const files = {
      'src/util.php': `<?php
class Util { public static function substr($s, $o, $l) { return $s; } }
class Other { public static function substr($s, $o, $l) { return $s; } }
function chop($s) { return substr($s, 0, 3); }
`,
    };

    const registry = buildRegistry();
    const root = mkdtempSync(join(tmpdir(), 'sgr-builtin-'));
    dirs.push(root);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src/util.php'), files['src/util.php']);

    const db = GraphDb.open({ path: ':memory:', root });
    await index({ root, db, registry });

    // Without the vocabulary: a candidate list pointing at one of two classes.
    resolve({ db });
    expect(ref(db, 'substr')?.confidence).toBe(0.25);

    // With it: unresolved, and classified as the builtin it is.
    resolve({ db, builtins: registry.languageVocabulary() });
    const call = ref(db, 'substr');
    expect(call?.resolved_symbol).toBeNull();
    expect(call?.confidence).toBe(0);
  });

  test('a real polyfill of a builtin still resolves', async () => {
    // Only the candidate rung is refused. One declaration of that name in the
    // repository is not a guess, and refusing it would be the overreach this
    // rule exists to prevent.
    const registry = buildRegistry();
    const root = mkdtempSync(join(tmpdir(), 'sgr-polyfill-'));
    dirs.push(root);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src/poly.js'), `export function fetch(url) { return url; }
export function load(u) { return fetch(u); }
`);

    const db = GraphDb.open({ path: ':memory:', root });
    await index({ root, db, registry });
    resolve({ db, builtins: registry.languageVocabulary() });

    expect(ref(db, 'fetch')?.confidence).toBeGreaterThanOrEqual(0.5);
  });
});

describe('machine-generated files', () => {
  test('a minified bundle is recorded but not parsed', async () => {
    // One WordPress plugin's `assets/src/libs/d3.js` contributes 6,412 symbols
    // named `Zn`, `a` and `Ru`, and 38% of that repository's references live in
    // six vendored bundles. Every one of those names joins the candidate set for
    // every other file in the repository.
    const root = mkdtempSync(join(tmpdir(), 'sgr-gen-'));
    dirs.push(root);
    mkdirSync(join(root, 'libs'), { recursive: true });
    writeFileSync(join(root, 'app.js'), `import { thing } from './libs/lib.min.js';\nexport function go() { return thing(); }\n`);
    writeFileSync(join(root, 'libs/lib.min.js'), `function a(b){return b}${'/*'.padEnd(6000, 'x')}*/export{a as thing};\n`);
    // A bundle without a telling name: long lines throughout is the signal.
    writeFileSync(join(root, 'libs/bundle.js'), `var Zn=1;${'x'.repeat(6000)}\nvar Ru=2;${'y'.repeat(6000)}\n`);

    const db = GraphDb.open({ path: ':memory:', root });
    const report = await index({ root, db, registry: buildRegistry() });
    expect(report.generated.sort()).toEqual(['libs/bundle.js', 'libs/lib.min.js']);

    // Recorded, so it is visible and nothing pretends it is absent.
    const files = db.db.query<{ path: string; lang: string | null }, []>(`SELECT path, lang FROM files ORDER BY path`).all();
    expect(files.map((f) => f.path)).toEqual(['app.js', 'libs/bundle.js', 'libs/lib.min.js']);
    expect(files.find((f) => f.path === 'libs/bundle.js')?.lang).toBeNull();
    expect(db.db.query<{ c: number }, []>(`SELECT count(*) c FROM symbols WHERE name = 'Zn'`).get()?.c).toBe(0);
  });

  test('one long line does not make a file generated', async () => {
    // WordPress's twentytwentyone/block-patterns.php has a 6,808-character line
    // of pattern markup and SimplePie's Parser.php a 6,618-character regex.
    // Both are source, and skipping either drops real declarations silently.
    const root = mkdtempSync(join(tmpdir(), 'sgr-long-'));
    dirs.push(root);
    writeFileSync(
      join(root, 'patterns.php'),
      `<?php\nfunction patterns() {\n  $markup = '${'<!-- wp:paragraph --><p>x</p>'.repeat(300)}';\n  return $markup;\n}\n`,
    );

    const db = GraphDb.open({ path: ':memory:', root });
    const report = await index({ root, db, registry: buildRegistry() });
    expect(report.generated).toEqual([]);
    expect(db.db.query<{ c: number }, []>(`SELECT count(*) c FROM symbols WHERE name = 'patterns'`).get()?.c).toBe(1);
  });
});

describe('an import names a file, not just a name', () => {
  test('two packages exporting one name resolve to the one that was imported', async () => {
    // The monorepo case, and the worst failure found in validation: 226 of 1,927
    // resolved import bindings in one repository pointed at the wrong file, at
    // confidence 0.95, because the binding was satisfied by any symbol of that
    // name anywhere in the tree.
    const { db } = await build({
      'packages/a/utils.ts': `export function cn(x: string) { return 'a' + x; }`,
      'packages/b/utils.ts': `export function cn(x: string) { return 'b' + x; }`,
      'packages/b/view.ts': `import { cn } from './utils';\nexport function render() { return cn('x'); }`,
    });

    const target = db.db
      .query<{ path: string; confidence: number }, []>(
        `SELECT f.path, r.confidence FROM refs r
           JOIN symbols s ON s.id = r.resolved_symbol
           JOIN files f   ON f.id = s.file_id
          WHERE r.name = 'cn' AND r.role = 'call'`,
      )
      .get();
    expect(target?.path).toBe('packages/b/utils.ts');
    expect(target?.confidence).toBe(0.95);
  });

  test('a barrel is followed to the file that declares the name', async () => {
    // `import { AuthError } from './backend'` where index.ts only re-exports.
    // The name is not declared in the file the import names, and matching the
    // bare name across the repository answered with an unrelated directory's
    // class. Barrels are how every modern TypeScript package presents itself.
    const { db } = await build({
      'src/backend/base.ts': `export class AuthError extends Error {}`,
      'src/backend/index.ts': `export * from './base';`,
      'src/other/AuthError.ts': `export class AuthError extends Error {}`,
      'src/app.ts': `import { AuthError } from './backend/index';\nexport function boom() { throw new AuthError(); }`,
    });

    const call = db.db
      .query<{ path: string | null; confidence: number }, []>(
        `SELECT f.path, r.confidence FROM refs r
           LEFT JOIN symbols s ON s.id = r.resolved_symbol
           LEFT JOIN files f   ON f.id = s.file_id
          WHERE r.name = 'AuthError' AND r.role = 'new'`,
      )
      .get();
    expect(call?.path).toBe('src/backend/base.ts');
    expect(call?.confidence).toBe(0.95);
  });

  test('a named re-export is followed, and a nested barrel is followed twice', async () => {
    const { db } = await build({
      'src/core/error.ts': `export class AuthError extends Error {}`,
      'src/core/index.ts': `export { AuthError } from './error';`,
      'src/index.ts': `export * from './core';`,
      'src/other/AuthError.ts': `export class AuthError extends Error {}`,
      'app.ts': `import { AuthError } from './src';\nexport function boom() { throw new AuthError(); }`,
    });

    const call = db.db
      .query<{ path: string | null; confidence: number }, []>(
        `SELECT f.path, r.confidence FROM refs r
           LEFT JOIN symbols s ON s.id = r.resolved_symbol
           LEFT JOIN files f   ON f.id = s.file_id
          WHERE r.name = 'AuthError' AND r.role = 'new'`,
      )
      .get();
    expect(call?.path).toBe('src/core/error.ts');
  });
});
