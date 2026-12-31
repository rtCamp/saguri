import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';

import { resolve, type ResolveReport } from './index.ts';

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
    // Needs PSR-4 and scope: without them `use App\Models\User;` never
    // resolves.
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

  test('a JSX element resolves to the component it renders', async () => {
    const { db } = await build({
      'src/code-viewer.tsx': `export function CodeViewer(props: { file: string }) { return null; }`,
      'src/App.tsx': `
import { CodeViewer } from './code-viewer.tsx';
export function App() { return <CodeViewer file="a.ts" />; }
`,
    });
    const e = edge(db, 'App', 'CodeViewer');
    expect(e).toBeTruthy();
    expect(e!.confidence).toBeGreaterThanOrEqual(0.9);
  });

  test('a lowercase JSX tag is a DOM element, not a symbol in this repository', async () => {
    const { db } = await build({
      'src/section.tsx': `export function section() { return null; }`,
      'src/Page.tsx': `
import { section } from './section.tsx';
export function Page() { return <section>{String(section)}</section>; }
`,
    });
    // The `<section>` tag must not resolve to the imported function; the bare
    // read of `section` in the body is a different reference entirely.
    const rows = db.db
      .query<{ n: number }, []>(
        `SELECT COUNT(*) AS n FROM edges e JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst
           WHERE s.qname = 'Page' AND d.qname = 'section' AND e.type = 'calls'`,
      )
      .get();
    expect(rows!.n).toBe(0);
  });

  test('a closing tag does not double-count the element it closes', async () => {
    const { db } = await build({
      'src/panel.tsx': `export function Panel(props: { children?: unknown }) { return null; }`,
      'src/App.tsx': `
import { Panel } from './panel.tsx';
export function App() { return <Panel>hi</Panel>; }
`,
    });
    const e = edge(db, 'App', 'Panel');
    expect(e).toBeTruthy();
    expect(e!.weight).toBe(1);
  });

  test('a src-layout package resolves to the package below the source root', async () => {
    // psf/requests: the package is `src/requests/`, so `requests.utils` has a
    // leading segment matching no top-level directory and reads as a dependency.
    const { db } = await build(
      {
        'src/requests/__init__.py': `from .utils import guess_json_utf\n`,
        'src/requests/utils.py': `def guess_json_utf(data):\n    return None\n`,
        'tests/test_utils.py': `
from requests.utils import guess_json_utf

def test_it():
    guess_json_utf(b"")
`,
      },
      { configured: true },
    );
    const e = edge(db, 'test_it', 'guess_json_utf');
    expect(e).toBeTruthy();
    expect(e!.confidence).toBeGreaterThanOrEqual(0.9);
  });

  test('an import is a dependency even when nothing in the file calls it', async () => {
    // A re-export barrel: `__init__.py` imports and calls nothing. Deleting
    // `api.py` still breaks it.
    const { db } = await build(
      {
        'src/pkg/__init__.py': `from .api import get\n`,
        'src/pkg/api.py': `def get(url):\n    return url\n`,
      },
      { configured: true },
    );
    const row = db.db
      .query<{ n: number }, []>(
        `SELECT COUNT(*) AS n FROM deps d
           JOIN files f1 ON f1.id = d.file_id JOIN files f2 ON f2.id = d.depends_on
          WHERE f1.path = 'src/pkg/__init__.py' AND f2.path = 'src/pkg/api.py'`,
      )
      .get();
    expect(row!.n).toBe(1);
  });

  test('a bare module import is a dependency, though it binds no symbol', async () => {
    const { db } = await build(
      {
        'src/pkg/__init__.py': `codes = 1\n`,
        'tests/test_it.py': `
import pkg

def test_it():
    return pkg.codes
`,
      },
      { configured: true },
    );
    const row = db.db
      .query<{ n: number }, []>(
        `SELECT COUNT(*) AS n FROM deps d
           JOIN files f1 ON f1.id = d.file_id JOIN files f2 ON f2.id = d.depends_on
          WHERE f1.path = 'tests/test_it.py' AND f2.path = 'src/pkg/__init__.py'`,
      )
      .get();
    expect(row!.n).toBe(1);
  });

  test('a file depends on the module it imports from, even when the name lives in a dependency', async () => {
    // requests/compat.py re-exports urlparse from the standard library. The
    // name ends up in urllib; the dependency on compat.py is still real.
    const { db } = await build({
      'src/compat.ts': `export { join } from 'node:path';`,
      'src/util.ts': `
import { join } from './compat.ts';
export function p(a: string, b: string): string { return join(a, b); }
`,
    });
    const row = db.db
      .query<{ n: number }, []>(
        `SELECT COUNT(*) AS n FROM deps d
           JOIN files f1 ON f1.id = d.file_id JOIN files f2 ON f2.id = d.depends_on
          WHERE f1.path = 'src/util.ts' AND f2.path = 'src/compat.ts'`,
      )
      .get();
    expect(row!.n).toBe(1);
  });

  test('a parameter binding is not a file dependency', async () => {
    const { db } = await build({
      'a.ts': `export class Thing { run(): void {} }`,
      'b.ts': `
import { Thing } from './a.ts';
export function use(t: Thing): void { t.run(); }
`,
    });
    // b depends on a -- but via the import and the call, not because `t` is
    // bound as a parameter. The count is the point: one row, not one per binding.
    const row = db.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM deps`).get();
    expect(row!.n).toBe(1);
  });

  test('the edge count reports what resolution made, not what a pass left behind', async () => {
    // A framework pass writes edges too, and on a re-index its edges from the
    // previous run are still in the table while this one resolves. Counting
    // them made a warm rebuild of frappe report 47,938 edges where a cold one
    // reported 47,005 -- the same graph, measured twice.
    const { db } = await build({
      'a.ts': `export function target(): void {}`,
      'b.ts': `
import { target } from './a.ts';
export function caller(): void { target(); }
`,
    });

    // Attached to a.ts so a re-resolve scoped to b.ts leaves it in place, which
    // is the state a warm rebuild is in when the report is taken.
    const owner = db.db
      .query<{ id: string }, [string]>(
        `SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id
          WHERE f.path = ? AND s.kind != 'file' LIMIT 1`,
      )
      .get('a.ts')!.id;
    db.db.run(
      `INSERT INTO edges (src, dst, type, confidence, weight, meta)
       VALUES (?, ?, 'wordpress:fires', 1.0, 1.0, '{}')`,
      [owner, owner],
    );

    const again = resolve({ db, files: ['b.ts'] });
    const pass = db.db
      .query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM edges WHERE type = 'wordpress:fires'`)
      .get()!.n;
    const resolver = db.db
      .query<{ n: number }, []>(
        `SELECT COUNT(*) AS n FROM edges WHERE type IN ('calls','constructs','extends','implements','returns','reads','writes')`,
      )
      .get()!.n;

    expect(pass).toBe(1); // the pass edge survived the re-resolve
    expect(again.edges).toBe(resolver); // and is not in the resolver's count
  });

  test('a workspace package name resolves to the package that declares it', async () => {
    // The workspace-only case: no tsconfig `paths` anywhere, and the only thing that says
    // `@acme/adw` is first-party is that package's own package.json. Without
    // the workspace map the specifier reads as a dependency and the call is
    // never resolved at all.
    const { db } = await build(
      {
        'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
        'packages/adw/package.json': JSON.stringify({
          name: '@acme/adw',
          exports: { '.': './src/index.ts' },
        }),
        'packages/adw/src/index.ts': `export { canonicalJson } from './canonical.ts';`,
        'packages/adw/src/canonical.ts': `export function canonicalJson(value: unknown): string { return ''; }`,
        'packages/api/package.json': JSON.stringify({
          name: '@acme/api',
          exports: { '.': './src/index.ts' },
        }),
        'packages/api/src/index.ts': `
import { canonicalJson } from '@acme/adw';
export function digest(value: unknown): string { return canonicalJson(value); }
`,
      },
      { configured: true },
    );
    const e = edge(db, 'digest', 'canonicalJson');
    expect(e).toBeTruthy();
    expect(e!.confidence).toBeGreaterThanOrEqual(0.9);
  });

  test('a workspace name that names another package does not answer for this one', async () => {
    const { db } = await build(
      {
        'package.json': JSON.stringify({ name: 'root', workspaces: ['packages/*'] }),
        'packages/one/package.json': JSON.stringify({ name: '@w/one', exports: { '.': './src/index.ts' } }),
        'packages/one/src/index.ts': `export function shared(): void {}`,
        'packages/two/package.json': JSON.stringify({ name: '@w/two', exports: { '.': './src/index.ts' } }),
        'packages/two/src/index.ts': `export function shared(): void {}`,
        'packages/app/package.json': JSON.stringify({ name: '@w/app', exports: { '.': './src/index.ts' } }),
        'packages/app/src/index.ts': `
import { shared } from '@w/two';
export function run(): void { shared(); }
`,
      },
      { configured: true },
    );
    expect(edge(db, 'run', 'shared')).toBeTruthy();
    const rows = db.db
      .query<{ path: string }, []>(
        `SELECT f.path FROM edges e JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst
           JOIN files f ON f.id = d.file_id WHERE s.qname = 'run' AND e.type = 'calls'`,
      )
      .all();
    expect(rows.map((r) => r.path)).toEqual(['packages/two/src/index.ts']);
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
    expect(JSON.parse(r!.meta).candidateKind).toBe('untyped-receiver');
  });

  test('duplicate declarations are distinguished from an untyped receiver', async () => {
    const { db } = await build({
      'a.php': `<?php function helper() {}`,
      'b.php': `<?php function helper() {}`,
      'c.php': `<?php function go() { helper(); }`,
    });
    expect(JSON.parse(ref(db, 'helper')!.meta).candidateKind).toBe('duplicate-declaration');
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
    writeFileSync(
      join(root, 'user.php'),
      `<?php
namespace App;
class User { public function f(Lib $l) { $l->go(); } }`,
    );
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

  test('a transitive dependent relinks, and an unrelated file does not', async () => {
    // `deps` records the file an answer was found in, so a chain collapses to
    // direct edges: `Top::f` resolves `go` to `Base` in c.php, not to `Mid`, and
    // one hop from c.php reaches both files that depend on it. z.php is the
    // control -- it has an unresolved reference of its own, and must stay out of
    // the batch anyway because c.php declares nothing by that name.
    const root = mkdtempSync(join(tmpdir(), 'sgr-chain-'));
    dirs.push(root);
    writeFileSync(join(root, 'c.php'), `<?php namespace App; class Base { public function go() {} }`);
    writeFileSync(join(root, 'b.php'), `<?php namespace App; class Mid extends Base {}`);
    writeFileSync(
      join(root, 'a.php'),
      `<?php
namespace App;
class Top { public function f(Mid $m) { $m->go(); } }`,
    );
    writeFileSync(
      join(root, 'z.php'),
      `<?php
namespace App;
class Zed { public function q() { return nothing_declares_this(); } }`,
    );

    const db = GraphDb.open({ path: ':memory:', root });
    await index({ root, db, registry: buildRegistry() });
    resolve({ db });
    expect(edge(db, 'App\\Top::f', 'App\\Base::go')).toBeTruthy();

    // c.php, plus a.php and b.php which resolved into it. Never z.php, and
    // never the whole repository.
    expect(resolve({ db, files: ['c.php'] }).filesResolved).toBe(3);
    expect(edge(db, 'App\\Top::f', 'App\\Base::go')).toBeTruthy();
  });

  test('a declaration appearing for the first time reaches the file that was blind to it', async () => {
    // The hole `deps` cannot describe. A reference with no answer records no
    // dependency, so the file that later declares the name has nothing pointing
    // back at it, and the reference stayed unresolved until a full resolve --
    // an incremental graph that a full one would never have produced.
    const root = mkdtempSync(join(tmpdir(), 'sgr-added-'));
    dirs.push(root);
    writeFileSync(join(root, 'a.php'), `<?php function caller() { return helper(1); }`);

    const db = GraphDb.open({ path: ':memory:', root });
    const registry = buildRegistry();
    await index({ root, db, registry });
    resolve({ db });
    expect(ref(db, 'helper')?.resolved_symbol).toBeNull();

    writeFileSync(join(root, 'helper.php'), `<?php function helper($a) { return $a; }`);
    const rerun = await index({ root, db, registry });
    expect(rerun.changedPaths).toEqual(['helper.php']);

    // helper.php, plus a.php pulled in by the name it was waiting for.
    const scoped = resolve({ db, files: rerun.changedPaths });
    expect(scoped.filesResolved).toBe(2);
    expect(edge(db, 'caller', 'helper')).toBeTruthy();
  });

  test('a new declaration in another language does not widen the batch', async () => {
    // The bound on the rule above. Matching blind references by name alone let
    // one JavaScript file drag 620 PHP files into a WordPress relink -- the same
    // cross-language crossing that cost 10,054 false edges when the resolution
    // rungs allowed it.
    const root = mkdtempSync(join(tmpdir(), 'sgr-langbatch-'));
    dirs.push(root);
    writeFileSync(join(root, 'a.php'), `<?php function caller() { return handler(1); }`);

    const db = GraphDb.open({ path: ':memory:', root });
    const registry = buildRegistry();
    await index({ root, db, registry });
    resolve({ db, interop: registry.languageInterop() });
    expect(ref(db, 'handler')?.resolved_symbol).toBeNull();

    writeFileSync(join(root, 'handler.js'), `export function handler(a) { return a; }`);
    const rerun = await index({ root, db, registry });
    const scoped = resolve({ db, files: rerun.changedPaths, interop: registry.languageInterop() });

    // handler.js alone. The PHP call is not waiting on a JavaScript function.
    expect(scoped.filesResolved).toBe(1);
    expect(ref(db, 'handler')?.resolved_symbol).toBeNull();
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
    writeFileSync(
      join(root, 'a.php'),
      `<?php
namespace App;
class A { public function f(Lib $l) { $l->go(); $x = function() { return 1; }; } }`,
    );
    writeFileSync(
      join(root, 'b.php'),
      `<?php
namespace App;
class B { public function g(Lib $l) { $l->go(); $y = function() { return 2; }; } }`,
    );

    const db = GraphDb.open({ path: ':memory:', root });
    const registry = buildRegistry();
    await index({ root, db, registry });
    resolve({ db });

    const snapshot = () =>
      db.db
        .query<{ s: string }, []>(
          `SELECT COALESCE(group_concat(src||'>'||dst||':'||type),'') s
           FROM (SELECT src,dst,type FROM edges ORDER BY src,dst,type)`,
        )
        .get()?.s;
    const full = snapshot();

    writeFileSync(
      join(root, 'lib.php'),
      `<?php namespace App; class Lib { public function go() {} }\n// edit`,
    );
    const rerun = await index({ root, db, registry });
    resolve({ db, files: rerun.changedPaths });

    expect(snapshot()).toBe(full);
  });

  test('adding a file incrementally lands on the same graph as indexing it from scratch', async () => {
    // The convergence claim, for the one edit `deps` cannot reason about. Both
    // sides end at the same tree; only the route differs.
    const tree: Record<string, string> = {
      'a.php': `<?php namespace App; class Caller { public function go() { return helper(1); } }`,
      'other.php': `<?php namespace App; class Other { public function q() {} }`,
    };
    const added = `<?php namespace App; function helper($a) { return $a; }`;

    const snapshot = (db: GraphDb) =>
      db.db
        .query<{ s: string | null }, []>(
          `SELECT COALESCE(group_concat(x, char(10)), '') s FROM (
           SELECT COALESCE(a.qname, e.src)||' -'||e.type||'-> '||COALESCE(b.qname, e.dst)
                  ||' @'||e.confidence AS x
             FROM edges e
             LEFT JOIN symbols a ON a.id = e.src
             LEFT JOIN symbols b ON b.id = e.dst
            ORDER BY x)`,
        )
        .get()?.s ?? '';

    const build = async (files: Record<string, string>) => {
      const root = mkdtempSync(join(tmpdir(), 'sgr-addconv-'));
      dirs.push(root);
      for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
      const db = GraphDb.open({ path: ':memory:', root });
      const registry = buildRegistry();
      await index({ root, db, registry });
      return { root, db, registry };
    };

    const incremental = await build(tree);
    resolve({ db: incremental.db });
    writeFileSync(join(incremental.root, 'helper.php'), added);
    const rerun = await index({ root: incremental.root, db: incremental.db, registry: incremental.registry });
    resolve({ db: incremental.db, files: rerun.changedPaths });

    const scratch = await build({ ...tree, 'helper.php': added });
    resolve({ db: scratch.db });

    expect(snapshot(incremental.db)).toBe(snapshot(scratch.db));
    expect(snapshot(scratch.db)).toContain('App\\Caller::go -calls-> App\\helper');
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
      db.db
        .query<{ s: string }, []>(
          `SELECT COALESCE(group_concat(id||':'||COALESCE(resolved_symbol,'-')||':'||confidence),'') s
           FROM (SELECT id, resolved_symbol, confidence FROM refs ORDER BY id)`,
        )
        .get()?.s;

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
  /**
   * A tree that touches every pass whose output can feed the next run: a
   * docblock return type carried across two calls, a property type, a `catch`
   * clause, a psr-4 prefix and a tsconfig alias, a barrel, an import of a real
   * dependency, a call on a runtime global, an object literal's method, an
   * `isinstance` guard, a builtin, arity stubs, a name two files declare, and a
   * stated receiver type that does not have the member. Each of the five tiers
   * ends up non-empty, which is what the assertions below check first -- a
   * determinism test over an empty graph passes for the wrong reason.
   */
  const TREE: Record<string, string> = {
    'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'src/' } } }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['web/*'] } } }),
    'src/Mailer.php': `<?php
namespace App;
class Mailer {
  /** @var Queue */
  public $queue;
  /** @return Mailer */
  public function retry() { return $this; }
  public function send($to) { return strlen($to); }
}
`,
    'src/Queue.php': `<?php
namespace App;
class Queue { /** @return Queue */ public function push($job) { return $this; } }
`,
    'src/Job.php': `<?php
namespace App;
use App\\Mailer;
class Job {
  public function run(Mailer $m) {
    $again = $m->retry();
    $again->send('a@b.c');
    $m->queue->push('x')->push('y');
    try { $m->send('z'); } catch (Queue $e) { $e->push('q'); }
    $m->nowhere();
    helper(1);
    return __( 'Save' );
  }
}
`,
    'src/noop.php': `<?php function __() {}`,
    'src/h1.php': `<?php function helper($a) { return $a; }`,
    'src/h2.php': `<?php function helper($a) { return $a; }`,
    'web/lib.ts': `export class Widget { render() { return 1; } }`,
    'web/mid.ts': `export { Widget } from './lib';`,
    'web/index.ts': `export { Widget } from './mid';`,
    'web/app.ts': `import { Widget } from '@/index';
import { orderBy } from 'lodash';
const w = new Widget();
w.render();
orderBy([1]);
Math.round(1.4);
export const view = { round: function () { return 2; }, go: function () { return this.round(); } };
`,
    'py/model.py': `class Node:
    def walk(self): return self

class Leaf:
    def walk(self): return self

def visit(n):
    if isinstance(n, Node):
        n.walk()
    return len([])
`,
  };

  /** Everything the CLI passes, because a pass only reachable there still runs twice. */
  async function fresh() {
    const root = mkdtempSync(join(tmpdir(), 'sgr-det-'));
    dirs.push(root);
    for (const [path, content] of Object.entries(TREE)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const registry = buildRegistry();
    const db = GraphDb.open({ path: ':memory:', root });
    await index({ root, db, registry });
    const options = {
      db,
      interop: registry.languageInterop(),
      globals: registry.runtimeGlobals(),
      builtins: registry.languageVocabulary(),
      moduleMap: await registry.moduleMap(root),
    };
    return { db, options, run: () => resolve(options) };
  }

  const one = (db: GraphDb, sql: string) => db.db.query<{ s: string | null }, []>(sql).get()?.s ?? '';

  /**
   * Keyed by source coordinates rather than rowids, so the same snapshot
   * compares two runs over one index *and* one index against a fresh one.
   * Confidence and meta are in it deliberately: an answer that survives at a
   * lower confidence, or loses the evidence that explains it, is a changed
   * answer as far as an agent reading the graph is concerned.
   */
  const stateOf = (db: GraphDb) => ({
    refs: one(
      db,
      `SELECT group_concat(x, char(10)) s FROM (
         SELECT f.path||':'||r.line||':'||r.col||' '||r.role||' '||r.name
                ||' -> '||COALESCE(s.qname, '-')||' @'||r.confidence||' '||r.meta AS x
           FROM refs r JOIN files f ON f.id = r.file_id
           LEFT JOIN symbols s ON s.id = r.resolved_symbol
          ORDER BY f.path, r.line, r.col, r.role, r.name)`,
    ),
    edges: one(
      db,
      `SELECT group_concat(x, char(10)) s FROM (
         SELECT COALESCE(a.qname, e.src)||' -'||e.type||'-> '||COALESCE(b.qname, e.dst)
                ||' @'||e.confidence||' w'||e.weight||' '||e.meta AS x
           FROM edges e
           LEFT JOIN symbols a ON a.id = e.src
           LEFT JOIN symbols b ON b.id = e.dst
          ORDER BY x)`,
    ),
    // The table the bug wrote into: an inferred type stored here would make the
    // next run start from an index a fresh one would never have produced.
    bindings: one(
      db,
      `SELECT group_concat(x, char(10)) s FROM (
         SELECT f.path||':'||sc.line_start||' '||b.local_name||' '||b.kind
                ||' -> '||COALESCE(b.target_qname, '-')||'/'||COALESCE(t.qname, '-') AS x
           FROM bindings b
           JOIN scopes sc ON sc.id = b.scope_id
           JOIN files f ON f.id = sc.file_id
           LEFT JOIN symbols t ON t.id = b.target_symbol
          ORDER BY x)`,
    ),
  });

  const tiers = (r: ResolveReport) => ({ ...r, seconds: 0 });

  test('every reference keeps its answer, its confidence and its evidence', async () => {
    // Inference feeds itself, and for one commit it fed the *next run* too --
    // five references on WordPress core changed tier between two identical
    // runs. Nothing the resolver derives may outlive the run that derived it.
    const { db, run } = await fresh();
    const first = run();

    // Non-vacuity: the snapshot below only means something if the fixture
    // actually reached every pass that writes derived state.
    expect(first.resolved).toBeGreaterThan(10);
    expect(first.external).toBeGreaterThan(0);
    expect(first.receiverExternal).toBeGreaterThan(0);
    expect(first.runtimeReceiver).toBeGreaterThan(0);
    expect(first.ambiguous).toBeGreaterThan(0);
    expect(first.edges).toBeGreaterThan(0);
    expect(one(db, `SELECT count(*) s FROM bindings WHERE target_symbol IS NOT NULL`)).not.toBe('0');

    const state = stateOf(db);
    expect(state.refs).not.toBe('');
    expect(state.edges).not.toBe('');

    const second = run();
    expect(stateOf(db)).toEqual(state);
    const third = run();
    expect(stateOf(db)).toEqual(state);

    // The report is part of the answer: it is what `sgr index` prints and what
    // the blind-spot tools count, and a resolve that leaves the graph alone
    // while reporting a different breakdown of it is still non-deterministic.
    expect(tiers(second)).toEqual(tiers(first));
    expect(tiers(third)).toEqual(tiers(first));
  });

  test('a re-resolve lands where a fresh index does', async () => {
    // The stronger reading of the same property, and the one the bug actually
    // broke: not that run two matches run one, but that run two matches what a
    // clean checkout would have produced. A derived value written back into the
    // index passes the first test and fails this one.
    const reused = await fresh();
    reused.run();
    const reusedAgain = reused.run();

    const clean = await fresh();
    const cleanFirst = clean.run();

    expect(stateOf(reused.db)).toEqual(stateOf(clean.db));
    expect(tiers(reusedAgain)).toEqual(tiers(cleanFirst));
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

describe('what the repository says about its own layout', () => {
  test('an import reaches the re-export, not an interface member of that name', async () => {
    const { db } = await build({
      'say.ts': `export function say() {}`,
      'barrel.ts': `interface Props { say: () => void }\nexport { say } from './say';`,
      'app.ts': `import { say } from './barrel';\nsay();`,
    });
    const target = db.db
      .query<{ path: string }, []>(
        `SELECT f.path FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
      JOIN files f ON f.id = s.file_id WHERE r.role = 'call' AND r.name = 'say'`,
      )
      .get();
    expect(target?.path).toBe('say.ts');
  });

  test('a method called on an imported instance reaches its class', async () => {
    const { db } = await build({
      'store.ts': `class Store { load() {} }\nexport const store = new Store();\nexport const other = make();`,
      'index.ts': `export * from './store';`,
      'app.ts': `import { store as s, other } from './index';\ns.load();\nother.load();`,
      'near.ts': `class Near { load() {} }`,
    });
    const calls = db.db
      .query<{ line: number; qname: string }, []>(
        `SELECT r.line, s.qname FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
      JOIN files f ON f.id = r.file_id WHERE f.path = 'app.ts' AND r.role = 'call' AND r.confidence >= 0.5`,
      )
      .all();
    expect(calls).toEqual([{ line: 2, qname: 'Store.load' }]);
  });

  test('a call of a parameter never reaches a function that shares its name', async () => {
    const { db } = await build({
      'lib.js': `function $(id) {}\nfunction callback() {}\n`,
      'app.tsx': `function done() {}
interface Props { onClose: () => void }
export const Panel = ({ onClose, size }: Props) => { onClose(); size(); };
export function run(done, callback: () => void) { done(); callback(); [1].map(() => callback()); }
(function ($) { $('.menu'); })(jQuery);
export function direct() { done(); }
export const Menu = () => { const [open, setOpen] = useState(); setOpen(true); };
export const Other = () => { const setOpen = useSetter(); return setOpen; };
export function login(deps) { deps.store.save(); }
export const Dialog = (props: Props) => { const { onClose } = props; onClose(); };
define(function (Adapter) { new Adapter(); });
define(function () { function Adapter() {} return Adapter; });`,
      'app.test.ts': `const deps = {}; deps.store = { save() {} };`,
      'lib.py': `def finish():\n    pass\n\ndef size():\n    pass\n`,
      'app.py': `def run(finish):\n    finish()\n`,
    });
    const calls = db.db
      .query<{ line: number; name: string; qname: string | null }, []>(
        `SELECT r.line, r.name, s.qname FROM refs r
      LEFT JOIN symbols s ON s.id = r.resolved_symbol WHERE r.role IN ('call','new') AND s.id IS NOT NULL ORDER BY r.line`,
      )
      .all();
    expect(calls).toEqual([
      { line: 3, name: 'onClose', qname: 'Props.onClose' },
      { line: 6, name: 'done', qname: 'done' },
      { line: 10, name: 'onClose', qname: 'Props.onClose' },
      { line: 11, name: 'Adapter', qname: 'Adapter' },
    ]);
  });

  test('an awaited generic call is a call, and a method never reaches the variable it fills', async () => {
    const { db } = await build({
      'app.ts': `async function get<T>(url: string): Promise<T> {}
class Api { async send<T>(url: string): Promise<T> {} }
export async function run(api: Api, text: string) {
  const match = text.match(/x/);
  await get<string>('/a');
  await api.send<string[]>('/b');
}`,
    });
    const calls = db.db
      .query<{ line: number; name: string; qname: string | null }, []>(
        `SELECT r.line, r.name, s.qname FROM refs r
      LEFT JOIN symbols s ON s.id = r.resolved_symbol AND r.confidence >= 0.5 WHERE r.role = 'call' ORDER BY r.line`,
      )
      .all();
    expect(calls).toEqual([
      { line: 4, name: 'match', qname: null },
      { line: 5, name: 'get', qname: 'get' },
      { line: 6, name: 'send', qname: 'Api.send' },
    ]);
  });

  test('an alias written only in a Vite config names its folder', async () => {
    const { db } = await build(
      {
        'web/vite.config.js': `export default { resolve: { alias: {
  '@': path.resolve(__dirname, './src'), '~': fileURLToPath(new URL('./src/ui', import.meta.url)), '#/': \`\${__dirname}/kit/\`,
  'kept.js': path.resolve(__dirname, 'kept.js'), other: elsewhere() } } };`,
        'admin/vite.config.ts': `export default { resolve: { alias: [{ find: '@', replacement: path.resolve(import.meta.dirname, 'src') }, { find: '@pages', replacement: path.resolve(import.meta.dirname, '../pages') }] } };`,
        'web/src/go.js': `export function go() {}`,
        'admin/src/go.js': `export function go() {}`,
        'web/src/ui/box.js': `export function box() {}`,
        'web/kit/kit.js': `export function kit() {}`,
        'pages/list.js': `export function list() {}`,
        'web/src/app.js': `import { go } from '@/go';\nimport { box } from '~/box';\nimport { kit } from '#/kit';\ngo(); box(); kit();`,
        'admin/src/app.js': `import { go } from '@/go';\nimport { list } from '@pages/list';\ngo(); list();`,
      },
      { configured: true },
    );
    const calls = db.db
      .query<{ path: string; to: string }, []>(
        `SELECT f.path, t.path AS "to" FROM refs r JOIN files f ON f.id = r.file_id
      JOIN symbols s ON s.id = r.resolved_symbol JOIN files t ON t.id = s.file_id WHERE r.role = 'call' AND r.confidence = 0.95 ORDER BY f.path, r.off`,
      )
      .all();
    expect(calls.map((c) => `${c.path} ${c.to}`)).toEqual([
      'admin/src/app.js admin/src/go.js',
      'admin/src/app.js pages/list.js',
      'web/src/app.js web/src/go.js',
      'web/src/app.js web/src/ui/box.js',
      'web/src/app.js web/kit/kit.js',
    ]);
  });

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

  test('a package is not the folder that shares its path', async () => {
    const { db } = await build(
      {
        'storybook/test/index.js': `export function fn() {}`,
        'web/tsconfig.json': `{"compilerOptions":{"baseUrl":"."}}`,
        'web/lib/pick.ts': `export function pick() {}`,
        'web/app.ts': `import { fn } from 'storybook/test';\nimport { pick } from 'lib/pick';\nexport function run() { fn(); pick(); }`,
      },
      { configured: true },
    );
    expect(ref(db, 'fn')?.resolved_symbol).toBeNull();
    expect(JSON.parse(ref(db, 'fn')!.meta).external).toBe('storybook/test');
    expect(ref(db, 'pick')?.confidence).toBe(0.95);
  });

  test('a default import is what the file exports as default, whatever the importer calls it', async () => {
    const { db } = await build({
      'edit.js': `export function Edit() {}\nfunction Wrapped() {}\nexport default Wrapped;`,
      'memo.js': `function Card() {}\nexport default memo(Card);`,
      'panel/index.js': `export { default } from '../edit';`,
      'app.js': `import Edit from './edit';\nimport Panel from './panel';\nimport Card from './memo';\nexport function run() { Edit(); Panel(); Card(); }`,
    });
    const calls = db.db
      .query<{ name: string; to: string }, []>(
        `SELECT r.name, s.name AS "to" FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
      JOIN files f ON f.id = r.file_id WHERE f.path = 'app.js' AND r.role = 'call' ORDER BY r.off`,
      )
      .all();
    expect(calls.map((c) => `${c.name} ${c.to}`)).toEqual(['Edit Wrapped', 'Panel Wrapped', 'Card Card']);
  });

  test('a default import of a file that is not here links to nothing', async () => {
    const { db } = await build(
      {
        'tsconfig.json': `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`,
        'src/field.js': `defineModel({ default: () => '' });`,
        'src/app.js': `import icon from '@/icon.svg';\nexport function run() { icon(); }`,
      },
      { configured: true },
    );
    expect(ref(db, 'icon')?.resolved_symbol).toBe(null);
  });

  test('the nearest package config owns a repeated monorepo alias', async () => {
    const { db } = await build(
      {
        'packages/a/tsconfig.json': `{"compilerOptions":{"paths":{"@/*":["src/*"]}}}`,
        'packages/a/src/util.ts': `export function pick() { return 'a'; }`,
        'packages/a/src/app.ts': `import { pick } from '@/util'; export function a() { return pick(); }`,
        'packages/b/tsconfig.json': `{"compilerOptions":{"paths":{"@/*":["src/*"]}}}`,
        'packages/b/src/util.ts': `export function pick() { return 'b'; }`,
        'packages/b/src/app.ts': `import { pick } from '@/util'; export function b() { return pick(); }`,
      },
      { configured: true },
    );

    const targets = db.db
      .query<{ owner: string; target: string }, []>(
        `
      SELECT owner.qname owner, f.path target FROM edges e
      JOIN symbols owner ON owner.id = e.src
      JOIN symbols callee ON callee.id = e.dst
      JOIN files f ON f.id = callee.file_id
      WHERE e.type = 'calls' AND callee.name = 'pick' ORDER BY owner.qname`,
      )
      .all();
    expect(targets).toEqual([
      { owner: 'a', target: 'packages/a/src/util.ts' },
      { owner: 'b', target: 'packages/b/src/util.ts' },
    ]);
  });

  test('a psr-4 namespace is first-party even though it names no directory', async () => {
    const { db } = await build(
      {
        'composer.json': `{"autoload": {"psr-4": {"App\\\\": "src/"}}}`,
        'src/Models/User.php': `<?php\nnamespace App\\Models;\nclass User { public function save() {} }`,
        'src/run.php': `<?php\nnamespace App;\nuse App\\Models\\User;\nfunction go() { $u = new User(); $u->save(); }`,
      },
      { configured: true },
    );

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

describe('namespace objects', () => {
  test('an assigned object literal method resolves through its full path across files', async () => {
    const { db } = await build({
      'media.js': `wp.media.view = { frame: { open: function () { return 1; } } };`,
      'app.js': `export function show() { return wp.media.view.frame.open(); }`,
      'noise.js': `const other = { open: function () {} };`,
    });

    const call = ref(db, 'open');
    expect(call?.confidence).toBe(0.91);
    expect(edge(db, 'show', 'open')).toBeDefined();
  });
});

describe('container element types', () => {
  test('a constructed element types only that exact index', async () => {
    const { db } = await build({
      'a.php': `<?php
class Int64 { function toInt64() {} }
class Int32 { function toInt64() {} }
function convert() { $f[0] = new Int64(); $f[0]->toInt64(); }
`,
    });
    expect(ref(db, 'toInt64')?.confidence).toBe(0.9);
    expect(edge(db, 'convert', 'Int64::toInt64')).toBeDefined();
  });

  test('one constructed element does not type a heterogeneous sibling', async () => {
    const { db } = await build({
      'a.php': `<?php
class A { function run() {} }
class B { function run() {} }
function mixed() { $args['left'] = new A(); $args['right']->run(); }
`,
    });
    expect(ref(db, 'run')?.confidence).toBe(0.25);
    expect(JSON.parse(ref(db, 'run')!.meta).candidateKind).toBe('untyped-receiver');
  });

  test('a docblock element type resolves the labelled Curve25519 shape', async () => {
    const { db } = await build({
      'a.php': `<?php
class Int64 { function toInt64() {} }
class Int32 { function toInt64() {} }
/** @var Int64[] $f */
function convert() { $f[2]->toInt64(); }
`,
    });
    expect(ref(db, 'toInt64')?.confidence).toBe(0.9);
    expect(edge(db, 'convert', 'Int64::toInt64')).toBeDefined();
  });

  test('ArrayAccess offsetGet types an indexed receiver from its class', async () => {
    const { db } = await build({
      'a.php': `<?php
class Int64 { function toInt64() {} }
class Int32 { function toInt64() {} }
class Fe {
  /** @return Int64 */
  function offsetGet($i) {}
}
function convert(Fe $f) { $f[2]->toInt64(); }
`,
    });
    expect(ref(db, 'toInt64')?.confidence).toBe(0.9);
    expect(edge(db, 'convert', 'Int64::toInt64')).toBeDefined();
  });
});

describe('propagated types outrank weak name guesses', () => {
  test('a call return type upgrades an earlier ambiguous member answer', async () => {
    const { db } = await build({
      'a.php': `<?php
class A { function go() {} }
class B { function go() {} }
function make(): A { return new A(); }
function run() { $x = make(); $x->go(); }
`,
    });
    expect(ref(db, 'go')?.confidence).toBe(0.9);
    expect(edge(db, 'run', 'A::go')).toBeDefined();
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

    // A first index that was stopped halfway has files but no signature.
    db.db.run("DELETE FROM meta WHERE key = 'extractor_signature'");
    expect((await index({ root, db, registry })).parsed).toBe(1);
  });
});

describe('Python modules, super() and local functions', () => {
  test('a call reaches the file the import names, the parent class, or the function beside it', async () => {
    const { db } = await build({
      'app/__init__.py': `from app.core import ready\n`,
      'app/core.py': `def ready(): pass\n`,
      'app/api/__init__.py': ``,
      'app/api/helpers.py': `def run(): pass\nclass Job: pass\n`,
      'app/other.py': `def run(): pass\nclass Job: pass\ndef ready(): pass\n`,
      'app/main.py': `import app
import app.api.helpers
from app.api import helpers
from .api import helpers as h
class Base:
    def save(self): pass
class Doc(Base):
    def save(self):
        super().save()
        def later(): pass
        later()
def go():
    helpers.run()
    h.Job()
    app.api.helpers.run()
    app.ready()
def shadowed(helpers):
    helpers.run()
`,
    });
    const calls = db.db
      .query<{ line: number; qname: string; path: string }, []>(
        `SELECT r.line, s.qname, f.path FROM refs r
      JOIN symbols s ON s.id = r.resolved_symbol JOIN files f ON f.id = s.file_id WHERE r.confidence >= 0.5 AND r.role IN ('call', 'new') ORDER BY r.line`,
      )
      .all();
    expect(calls.map((c) => `${c.line} ${c.path} ${c.qname}`)).toEqual([
      '9 app/main.py Base.save',
      '11 app/main.py Doc.later',
      '13 app/api/helpers.py run',
      '14 app/api/helpers.py Job',
      '15 app/api/helpers.py run',
      '16 app/core.py ready',
    ]);
  });
});

describe('where an inherited member is found', () => {
  test('a trait before the parent class, and an interface last', async () => {
    const { db } = await build({
      'a.php': `<?php
interface Has { public function settings(); public function name(); }
trait Settings { public function settings() {} public function shared() {} }
class Base { public function name() {} public function shared() {} }
class Module extends Base implements Has { use Settings;
  public function run() { $this->settings(); $this->name(); $this->shared(); }
}`,
    });
    const called = db.db
      .query<{ qname: string }, []>(
        `SELECT s.qname FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
      WHERE r.role = 'call' ORDER BY r.off`,
      )
      .all()
      .map((row) => row.qname);
    expect(called).toEqual(['Settings::settings', 'Base::name', 'Settings::shared']);
  });

  test('the parent class before a trait that only asks for the method', async () => {
    const { db } = await build({
      'a.php': `<?php
trait Embed { abstract public function get( $key ); }
class Model { public function get( $key ) {} }
class Course extends Model { use Embed;
  public function run() { $this->get( 'id' ); }
}`,
    });
    expect(
      db.db
        .query<{ qname: string }, []>(
          `SELECT s.qname FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
      WHERE r.role = 'call'`,
        )
        .all()
        .map((row) => row.qname),
    ).toEqual(['Model::get']);
  });
});

describe('names the language defines', () => {
  test('a bare PHP name means the namespace it is written in or the global one', async () => {
    const { db } = await build({
      'http.php': `<?php namespace Vendor\\Http; function json_decode() {} class Client {}`,
      'one/Archive.php': `<?php namespace One; class Archive { public static function open() {} }`,
      'two/Archive.php': `<?php namespace Two; class Archive { public static function open() {} }`,
      'one/Page.php': `<?php namespace One; class Page { public static function open() { Archive::open(); } }`,
      'copy/a.php': `<?php class Copy { public static function log() {} public static function run() { Copy::log(); } }`,
      'copy/b.php': `<?php class Copy { public static function log() {} public static function run() { Copy::log(); } }`,
      'plain.php': `<?php function plain() { json_decode(''); new Client(); collect(1); }`,
      'real.php': `<?php function collect($a) {}`,
      'one/blocks.php': `<?php namespace One\\Blocks; function register() {}`,
      'other/blocks.php': `<?php namespace Two\\Blocks; function register() {}`,
      'one/Boot.php': `<?php namespace One; use Two as T; class Boot { public static function halt() {} public static function instance() { Blocks\\register(); Elsewhere::instance(); boot::halt(); Parts\\Menu::show(); T\\Archive::open(); } }`,
      'one/Menu.php': `<?php namespace One\\Parts; class Menu { public static function show() {} }`,
      'two/Menu.php': `<?php namespace Two\\Parts; class Menu { public static function show() {} }`,
      'stub.php': `<?php function collect() { return func_get_args(); }`,
    });
    const calls = db.db
      .query<{ name: string; qname: string }, []>(
        `SELECT r.name, s.qname FROM refs r
      JOIN symbols s ON s.id = r.resolved_symbol WHERE r.confidence >= 0.5`,
      )
      .all();
    expect(calls.map((call) => call.qname).sort()).toEqual([
      'Copy::log',
      'Copy::log',
      'One\\Archive::open',
      'One\\Blocks\\register',
      'One\\Boot::halt',
      'One\\Parts\\Menu::show',
      'Two\\Archive::open',
    ]);
    // Each copy's call stays in its own file.
    expect(
      db.db
        .query(
          `SELECT count(*) c FROM refs r JOIN symbols s ON s.id = r.resolved_symbol WHERE r.name = 'log' AND s.file_id = r.file_id`,
        )
        .get(),
    ).toEqual({ c: 2 });
  });

  test('a PHP class named in full is that class, in a parent and in a return type', async () => {
    const { db } = await build({
      'lib.php': `<?php namespace Lib\\One; class Report {} class Csv {}`,
      'other.php': `<?php namespace Lib\\Two; class Report {}`,
      'make.php': `<?php namespace App;
class Make {
  /** @return \\Lib\\One\\Report */
  public function doc() {}
  public function code(): \\Lib\\Two\\Report {}
}`,
      'plain.php': `<?php class Sheet extends Lib\\One\\Csv {}
/** @return Lib\\One\\Csv */
function sheet() {}`,
    });
    const links = db.db
      .query<{ src: string; type: string; dst: string }, []>(
        `SELECT s.name src, e.type, d.qname dst FROM edges e
      JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst WHERE e.type IN ('returns', 'extends') AND e.confidence >= 0.5`,
      )
      .all();
    expect(links.map((l) => `${l.src} ${l.type} ${l.dst}`).sort()).toEqual([
      'Sheet extends Lib\\One\\Csv',
      'code returns Lib\\Two\\Report',
      'doc returns Lib\\One\\Report',
      'sheet returns Lib\\One\\Csv',
    ]);
  });

  test('a type is one of its own namespace, and a property keeps the type its parent class gives it', async () => {
    const { db } = await build({
      'a.php': `<?php namespace A; class Config { function ns() {} }`,
      'b.php': `<?php namespace B; class Config { function ns() {} }`,
      'global.php': `<?php class Config { function ns() {} } class Error { function code() {} }`,
      'base.php': `<?php namespace A; class Base { protected $config; private $error;
  function __construct( Config $config, Error $error ) { $this->config = $config; $this->error = $error; $error->code(); } }`,
      'child.php': `<?php namespace A; class Child extends Base { function run() { $this->config->ns(); } }`,
      'made.php': `<?php namespace B; ( new \\A\\Child() )->run(); ( new Config() )->ns();`,
    });
    const calls = db.db
      .query<{ path: string; qname: string }, []>(
        `SELECT f.path, s.qname FROM refs r JOIN files f ON f.id = r.file_id
      JOIN symbols s ON s.id = r.resolved_symbol WHERE r.role = 'call' AND r.confidence >= 0.5 ORDER BY f.path, r.off`,
      )
      .all();
    expect(calls).toEqual([
      { path: 'base.php', qname: 'Error::code' },
      { path: 'child.php', qname: 'A\\Config::ns' },
      { path: 'made.php', qname: 'A\\Child::run' },
      { path: 'made.php', qname: 'B\\Config::ns' },
    ]);
  });

  test('a property of an object whose class is known has the type that class gives it', async () => {
    const { db } = await build({
      'cart.php': `<?php class Cart { function add() {} } class Other { function add() {} }`,
      'shop.php': `<?php class Base { /** @var Cart */ public $cart; } class Shop extends Base {}
/** @return Shop */ function shop() {}`,
      'use.php': `<?php class Page { private Shop $shop; function run( Shop $s, $x ) {
  shop()->cart->add(); $this->shop->cart->add(); $s->cart->add(); $x->cart->add(); } }`,
    });
    const calls = db.db
      .query<{ receiver: string; qname: string }, []>(
        `SELECT r.receiver, s.qname FROM refs r
      JOIN symbols s ON s.id = r.resolved_symbol WHERE r.name = 'add' AND r.confidence >= 0.5 ORDER BY r.off`,
      )
      .all();
    expect(calls).toEqual([
      { receiver: 'shop()->cart', qname: 'Cart::add' },
      { receiver: '$this->shop->cart', qname: 'Cart::add' },
      { receiver: '$s->cart', qname: 'Cart::add' },
    ]);
  });

  test('a method handed on to another object is not the method it is written in', async () => {
    const { db } = await build({
      'cart.php': `<?php class Cart {
  function add() { $this->store->add(); app()->add(); $this->store->total(); }
  function total() { ( new self() )->total(); }
  static function get() { Cart::make()->get(); }
}`,
    });
    const calls = db.db
      .query<{ line: number; receiver: string }, []>(
        `SELECT line, receiver FROM refs
      WHERE role = 'call' AND receiver IS NOT NULL AND confidence >= 0.5 ORDER BY off`,
      )
      .all();
    expect(calls).toEqual([
      { line: 3, receiver: '( new self() )' },
      { line: 4, receiver: 'Cart::make()' },
    ]);
  });

  test('with its own method ruled out, the only other of the name is still a guess', async () => {
    const { db } = await build({
      'admin.php': `<?php class Admin { function type() { app()->question->type(); } }`,
      'report.php': `<?php class Report { function type() {} }`,
    });
    const calls = db.db
      .query<{ name: string }, []>(`SELECT name FROM refs WHERE name = 'type' AND confidence >= 0.5`)
      .all();
    expect(calls).toEqual([]);
  });

  test('a call written over several lines is still on the property it names', async () => {
    const { db } = await build({
      'route.php': `<?php class Route { private Action $action;
  function save() { $this
    ->action
    ->save(); } }`,
      'action.php': `<?php class Action { function save() {} }`,
      'other.php': `<?php class Other { function save() {} }`,
    });
    const calls = db.db
      .query<{ receiver: string; qname: string }, []>(
        `SELECT r.receiver, s.qname FROM refs r
      JOIN symbols s ON s.id = r.resolved_symbol WHERE r.role = 'call' AND r.confidence >= 0.5`,
      )
      .all();
    expect(calls).toEqual([{ receiver: '$this->action', qname: 'Action::save' }]);
  });

  test('of two parents with the same method, the one the class names first is used', async () => {
    const parent = (name: string) => `class ${name}:\n    def save(self):\n        pass\n`;
    const child = (name: string, parents: string) =>
      `from a import A\nfrom b import B\nclass ${name}(${parents}):\n    def run(self):\n        self.save()\n`;
    const { db } = await build({
      'a.py': parent('A'),
      'b.py': parent('B'),
      'c.py': child('C', 'A, B'),
      'd.py': child('D', 'B, A'),
      'e.py': 'from d import D\nclass E(D):\n    def run(self):\n        self.save()\n',
    });
    const calls = db.db
      .query<{ path: string; qname: string }, []>(
        `SELECT f.path, s.qname FROM refs r JOIN files f ON f.id = r.file_id
      JOIN symbols s ON s.id = r.resolved_symbol WHERE r.name = 'save' ORDER BY f.path`,
      )
      .all();
    expect(calls).toEqual([
      { path: 'c.py', qname: 'A.save' },
      { path: 'd.py', qname: 'B.save' },
      { path: 'e.py', qname: 'B.save' },
    ]);
  });

  test('a call never reaches a constant that shares the name of a method', async () => {
    const { db } = await build({
      'formatter.php': `<?php class Base { const close = 1; const open = 2; function open() { return $this; } function close() {} }
class Formatter extends Base { function run() { $this->open()->close(); } }`,
      'use.php': `<?php $f = new Formatter(); $f->close(); $b = new Base(); $b->open()->close(); Base::close();`,
    });
    const calls = db.db
      .query<{ kind: string; n: number }, []>(
        `SELECT s.kind, count(*) AS n FROM refs r
      JOIN symbols s ON s.id = r.resolved_symbol WHERE r.role = 'call' GROUP BY s.kind`,
      )
      .all();
    expect(calls).toEqual([{ kind: 'method', n: 6 }]);
  });

  test('this.render() is not the render of a class in another file', async () => {
    const { db } = await build({
      'select.js': `Select.prototype.open = function () { this.render(); this.close(); };`,
      'edit.js': `class Edit { render() {} }`,
      'box.js': `import { Base } from './base.js'; class Box extends Base { run() { this.close(); } }`,
      'base.js': `export class Base { close() {} }`,
    });
    const calls = db.db
      .query<{ path: string; qname: string }, []>(
        `SELECT f.path, s.qname FROM refs r JOIN files f ON f.id = r.file_id
      JOIN symbols s ON s.id = r.resolved_symbol WHERE r.role = 'call' AND r.confidence >= 0.5`,
      )
      .all();
    expect(calls).toEqual([{ path: 'box.js', qname: 'Base.close' }]);
  });

  test('PHP names match in any mix of cases, and JavaScript names do not', async () => {
    const { db } = await build({
      'field.php': `<?php class acf_field { function setUp() {} } function WC() {}`,
      'user.php': `<?php class User extends ACF_Field { function run() { $this->setup(); wc(); new Acf_Field(); } }`,
      'a.js': `function WC2() {}`,
      'b.js': `wc2();`,
    });
    const refs = db.db
      .query<{ name: string; qname: string }, []>(
        `SELECT r.name, s.qname FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
      WHERE r.confidence >= 0.5 AND r.role IN ('extends', 'call', 'new') ORDER BY r.off`,
      )
      .all();
    expect(refs).toEqual([
      { name: 'ACF_Field', qname: 'acf_field' },
      { name: 'setup', qname: 'acf_field::setUp' },
      { name: 'wc', qname: 'WC' },
      { name: 'Acf_Field', qname: 'acf_field' },
    ]);
  });

  test('a PHP function and a class spelled alike but for case are told apart', async () => {
    const { db } = await build({
      'scripts.php': `<?php function wp_scripts(): WP_Scripts { return new WP_Scripts(); }`,
      'class.php': `<?php class WP_Scripts { function add() {} }`,
      'trim.php': `<?php class Trim { function run() { return trim( 'a' ); } }`,
      'use.php': `<?php wp_scripts()->add();`,
    });
    const refs = db.db
      .query<{ name: string; kind: string }, []>(
        `SELECT r.name, s.kind FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
      WHERE r.confidence >= 0.5 ORDER BY r.file_id, r.off`,
      )
      .all();
    expect(refs.map((r) => `${r.name} ${r.kind}`).sort()).toEqual([
      'WP_Scripts class',
      'WP_Scripts class',
      'add method',
      'wp_scripts function',
    ]);
  });

  test('a required file is read like an imported one', async () => {
    const { db } = await build({
      'lib/check.js': `function validate() {}\nfunction stop() {}\nmodule.exports = { validate, stop };`,
      'other.js': `function validate() {}`,
      'a.js': `const { validate, stop: halt } = require('./lib/check');\nvalidate();\nhalt();`,
      'b.js': `const check = require('./lib/check');\ncheck.stop();`,
      'c.mjs': `const { validate } = await import('./lib/check.js');\nvalidate();`,
    });
    const calls = db.db
      .query<{ path: string; name: string; to: string; confidence: number }, []>(
        `SELECT f.path, s.name, sf.path AS "to", r.confidence
      FROM refs r JOIN files f ON f.id = r.file_id JOIN symbols s ON s.id = r.resolved_symbol JOIN files sf ON sf.id = s.file_id
      WHERE r.role = 'call' ORDER BY f.path, r.off`,
      )
      .all();
    expect(calls.map((c) => `${c.path} ${c.name} ${c.to} ${c.confidence}`)).toEqual([
      'a.js validate lib/check.js 0.95',
      'a.js stop lib/check.js 0.95',
      'b.js stop lib/check.js 0.95',
      'c.mjs validate lib/check.js 0.95',
    ]);
  });

  test('$this is the class in its own file, not another copy or a function of that name', async () => {
    const { db } = await build({
      'a.php': `<?php class Box { function open() {} }`,
      'b.php': `<?php class Box { function open() {} function run() { $this->open(); } }`,
      'c.php': `<?php function field() {} class field { function save() {} function run() { $this->save(); } }`,
      'd.php': `<?php class Other { function save() {} }`,
    });
    const calls = db.db
      .query<{ path: string; qname: string }, []>(
        `SELECT f.path, s.qname FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
      JOIN files f ON f.id = s.file_id WHERE r.role = 'call' AND r.confidence = 0.9 ORDER BY r.file_id`,
      )
      .all();
    expect(calls).toEqual([
      { path: 'b.php', qname: 'Box::open' },
      { path: 'c.php', qname: 'field::save' },
    ]);
  });

  test('a class shipped twice returns the copy in its own file', async () => {
    const copy = `<?php namespace Lib; class Query { public function where(): Query {} }`;
    const { db } = await build({ 'one/query.php': copy, 'two/query.php': copy });
    expect(
      db.db
        .query(
          `SELECT count(*) c FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
      WHERE r.role = 'return-type' AND s.file_id = r.file_id`,
        )
        .get(),
    ).toEqual({ c: 2 });
  });

  test('importing a PHP built-in never reaches another class or language of that name', async () => {
    const { db } = await build({
      'format.js': `function sprintf() {}`,
      'errors.php': `<?php namespace Vendor; class LogicException { public static function make() {} }`,
      'a.php': `<?php namespace App;
use LogicException;
use function sprintf;
function run() { sprintf('%s', 1); LogicException::make(); throw new LogicException(); }`,
    });
    expect(
      db.db.query(`SELECT count(*) c FROM refs WHERE role IN ('call', 'new') AND confidence > 0`).get(),
    ).toEqual({ c: 0 });
  });

  test('a PHP name written as global is only ever the global declaration', async () => {
    const { db } = await build({
      'timer.js': `var count = 1; function reset() {}`,
      'Vendor/errors.php': `<?php namespace Vendor; class RuntimeException { public static function make() {} } function chr() {}`,
      'polyfill.php': `<?php function str_contains() {}`,
      'a.php': `<?php namespace App;
use Vendor\\RuntimeException;
function run() { \\count([]); \\reset([]); \\chr(1); \\str_contains(); new \\RuntimeException(); }
function mine() { new RuntimeException(); }`,
    });
    const targets = (from: string) =>
      db.db
        .query<{ qname: string }, [string]>(
          `SELECT d.qname FROM edges e
      JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst WHERE s.qname = ?`,
        )
        .all(from)
        .map((row) => row.qname);
    expect(targets('App\\run')).toEqual(['str_contains']);
    expect(targets('App\\mine')).toEqual(['Vendor\\RuntimeException']);
  });

  test('parent:: reaches the parent class or nothing, never the method it is written in', async () => {
    const { db } = await build({
      'other.php': `<?php namespace Other; class Model { public function save() {} }`,
      'a.php': `<?php namespace App;
class Model { public function save() {} }
class Post extends Model {
  public function save() { parent::save(); }
  public function load() { parent::load(); }
}
class Job extends \\Vendor\\Queue\\Job { public function run() { parent::run(); } }`,
    });
    const calls = db.db
      .query<{ src: string; dst: string }, []>(
        `SELECT s.qname src, d.qname dst FROM edges e
      JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst WHERE e.type = 'calls'`,
      )
      .all();
    expect(calls).toEqual([{ src: 'App\\Post::save', dst: 'App\\Model::save' }]);
    expect(db.db.query(`SELECT count(*) c FROM refs WHERE role = 'call' AND confidence > 0`).get()).toEqual({
      c: 1,
    });
  });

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
    writeFileSync(
      join(root, 'src/poly.js'),
      `export function fetch(url) { return url; }
export function load(u) { return fetch(u); }
`,
    );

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
    writeFileSync(
      join(root, 'app.js'),
      `import { thing } from './libs/lib.min.js';\nexport function go() { return thing(); }\n`,
    );
    writeFileSync(
      join(root, 'libs/lib.min.js'),
      `function a(b){return b}${'/*'.padEnd(6000, 'x')}*/export{a as thing};\n`,
    );
    // A bundle without a telling name: long lines throughout is the signal.
    writeFileSync(
      join(root, 'libs/bundle.js'),
      `var Zn=1;${'x'.repeat(6000)}\nvar Ru=2;${'y'.repeat(6000)}\n`,
    );

    const db = GraphDb.open({ path: ':memory:', root });
    const report = await index({ root, db, registry: buildRegistry() });
    expect(report.generated.sort()).toEqual(['libs/bundle.js', 'libs/lib.min.js']);

    // Recorded, so it is visible and nothing pretends it is absent.
    const files = db.db
      .query<{ path: string; lang: string | null }, []>(`SELECT path, lang FROM files ORDER BY path`)
      .all();
    expect(files.map((f) => f.path)).toEqual(['app.js', 'libs/bundle.js', 'libs/lib.min.js']);
    expect(files.find((f) => f.path === 'libs/bundle.js')?.lang).toBeNull();
    expect(db.db.query<{ c: number }, []>(`SELECT count(*) c FROM symbols WHERE name = 'Zn'`).get()?.c).toBe(
      0,
    );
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
    expect(
      db.db.query<{ c: number }, []>(`SELECT count(*) c FROM symbols WHERE name = 'patterns'`).get()?.c,
    ).toBe(1);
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

  test('a name taken out of what a function returned is the one in the file of that function', async () => {
    const { db } = await build({
      'users.js': `import { defineStore } from 'pinia';
export const usersStore = defineStore('users', () => { function getUser() {} const load = () => {}; return { getUser, load }; });`,
      'other.js': `export class Other { getUser() {} } export function capture() {}`,
      'a.js': `import { usersStore } from './users.js';
import { useTelemetry } from 'elsewhere';
const { getUser, load: fetchAll } = usersStore();
const { capture } = useTelemetry();
function run() { getUser(); fetchAll(); capture(); }
function hidden(getUser) { getUser(); }`,
    });
    const calls = db.db
      .query<{ line: number; name: string; qname: string }, []>(
        `SELECT r.line, r.name, s.qname FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
      JOIN files f ON f.id = r.file_id WHERE f.path = 'a.js' AND r.role = 'call' AND r.line > 4 ORDER BY r.off`,
      )
      .all();
    expect(calls).toEqual([
      { line: 5, name: 'getUser', qname: 'getUser' },
      { line: 5, name: 'fetchAll', qname: 'load' },
    ]);
  });

  test('the default value of a parameter calls the function it names', async () => {
    const { db } = await build({
      'editor.js': `const cards = () => [];
const noop = () => {};
function editor({ load = { cards: cards() }, reset: again = cards() } = {}) { load(); again(); }
function button({ onClick = noop }) { onClick(); noop(); }`,
    });
    const calls = db.db
      .query<{ name: string; qname: string }, []>(
        `SELECT r.name, s.qname FROM refs r JOIN symbols s ON s.id = r.resolved_symbol
      WHERE r.role = 'call' AND r.confidence >= 0.5 ORDER BY r.off`,
      )
      .all();
    expect(calls).toEqual([
      { name: 'cards', qname: 'cards' },
      { name: 'cards', qname: 'cards' },
      { name: 'noop', qname: 'noop' },
    ]);
  });

  test('a renamed or default export names the declaration, not something else spelled that way', async () => {
    const { db } = await build({
      'lib.ts': `function o() {}\nfunction openBlock() { o(); }\nexport { openBlock as o };`,
      'use-select.ts': `export default function useSelect() {}`,
      'index.ts': `export { default as pick } from './use-select';`,
      'app.ts': `import { o as open } from './lib';\nimport { pick } from './index';\nopen();\npick();`,
    });
    const calls = db.db
      .query<{ name: string }, []>(
        `SELECT s.name FROM refs r JOIN files f ON f.id = r.file_id
      JOIN symbols s ON s.id = r.resolved_symbol WHERE f.path = 'app.ts' AND r.role = 'call' ORDER BY r.off`,
      )
      .all();
    expect(calls.map((c) => c.name)).toEqual(['openBlock', 'useSelect']);
  });

  test('a named re-export is followed through an arbitrarily deep barrel chain', async () => {
    const { db } = await build({
      'src/core/error.ts': `export class AuthError extends Error {}`,
      'src/core/index.ts': `export { AuthError } from './error';`,
      'src/middle/index.ts': `export * from '../../src/core';`,
      'src/index.ts': `export * from './middle';`,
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

describe('receivers that name a global', () => {
  /** The member reference called `name` on `receiver`, with what it resolved to. */
  const memberRef = (db: GraphDb, name: string, receiver: string) =>
    db.db
      .query<{ qname: string | null; confidence: number; meta: string }, [string, string]>(
        `SELECT s.qname, r.confidence, r.meta FROM refs r
           LEFT JOIN symbols s ON s.id = r.resolved_symbol
          WHERE r.name = ? AND r.receiver = ?`,
      )
      .get(name, receiver);

  test('an untyped `global $x` receiver does not take the same-file rung', async () => {
    // The audit's reproduction: `$wpdb` holds an object of a class this index
    // does not have, and `Query::prepare` is merely the nearest `prepare`.
    const { db } = await build({
      'src/Query.php': `<?php
class Query {
	public function prepare() {}
	public function run() {
		global $wpdb;
		return $wpdb->prepare( 'SELECT 1' );
	}
}
`,
    });
    expect(edge(db, 'Query::run', 'Query::prepare')).toBeFalsy();
    const r = memberRef(db, 'prepare', '$wpdb');
    expect(r?.qname).toBeNull();
    expect(JSON.parse(r!.meta).runtime).toBe('$wpdb');
    expect(JSON.parse(r!.meta).candidates).toBeUndefined();
  });

  test('an untyped `$GLOBALS[...]` receiver does not take the same-file rung', async () => {
    const { db } = await build({
      'src/Query.php': `<?php
class Query {
	public function prepare() {}
	public function run() { return $GLOBALS['wpdb']->prepare( 'SELECT 1' ); }
}
`,
    });
    expect(edge(db, 'Query::run', 'Query::prepare')).toBeFalsy();
    expect(memberRef(db, 'prepare', "$GLOBALS['wpdb']")?.qname).toBeNull();
  });

  test('an untyped global does not take the globally-unique rung either', async () => {
    const { db } = await build({
      'src/Cache.php': `<?php class Cache { public function flush() {} }`,
      'src/boot.php': `<?php function boot() { global $wp_object_cache; $wp_object_cache->flush(); }`,
    });
    expect(edge(db, 'boot', 'Cache::flush')).toBeFalsy();
  });

  test('a global typed by a function that assigns it still resolves', async () => {
    const { db } = await build({
      'src/Plug.php': `<?php class Plug { public function boot() {} }`,
      'src/init.php': `<?php function init() { global $plug; $plug = new Plug(); }`,
      'src/go.php': `<?php function go() { global $plug; $plug->boot(); return $GLOBALS['plug']->boot(); }`,
    });
    expect(edge(db, 'go', 'Plug::boot')?.confidence).toBe(0.9);
    expect(memberRef(db, 'boot', "$GLOBALS['plug']")?.qname).toBe('Plug::boot');
    expect(memberRef(db, 'boot', "$GLOBALS['plug']")?.confidence).toBe(0.9);
  });

  test('a global typed by a top-level assignment in another file resolves', async () => {
    // The usual shape of a plugin's main file: the instance is created at file
    // scope, which in PHP is the global scope, and read through `global` elsewhere.
    const { db } = await build({
      'plugin.php': `<?php
require __DIR__ . '/src/Plug.php';
$plug = new Plug();
`,
      'src/Plug.php': `<?php class Plug { public function boot() {} }`,
      'src/go.php': `<?php function go() { global $plug; $plug->boot(); }`,
    });
    expect(edge(db, 'go', 'Plug::boot')?.confidence).toBe(0.9);
  });

  test('two disagreeing top-level assignments leave the global untyped, not abstained', async () => {
    // The repository assigns it, so it is the repository's object: the name
    // rungs answer as they did before, here with both candidates.
    const { db } = await build({
      'a.php': `<?php $svc = new Alpha();`,
      'b.php': `<?php $svc = new Beta();`,
      'src/Alpha.php': `<?php class Alpha { public function run() {} }`,
      'src/Beta.php': `<?php class Beta { public function run() {} }`,
      'src/go.php': `<?php function go() { global $svc; $svc->run(); }`,
    });
    const r = memberRef(db, 'run', '$svc');
    expect(r?.confidence).toBe(0.25);
    expect(JSON.parse(r!.meta).runtime).toBeUndefined();
  });

  test('a type the index does not hold still disagrees with one it does', async () => {
    const { db } = await build({
      'a.php': `<?php $svc = new Known();`,
      'b.php': `<?php $svc = new \\Vendor\\External();`,
      'src/Known.php': `<?php class Known { public function run() {} }`,
      'src/Other.php': `<?php class Other { public function run() {} }`,
      'src/go.php': `<?php function go() { global $svc; $svc->run(); }`,
    });
    expect(memberRef(db, 'run', '$svc')?.confidence).toBe(0.25);
  });

  test('two spellings of the same class agree', async () => {
    const { db } = await build({
      'src/Plug.php': `<?php namespace App; class Plug { public function boot() {} }`,
      'src/Other.php': `<?php class Other { public function boot() {} }`,
      'a.php': `<?php use App\\Plug; function a() { global $plug; $plug = new Plug(); }`,
      'b.php': `<?php function b() { global $plug; $plug = new \\App\\Plug(); }`,
      'src/go.php': `<?php function go() { global $plug; $plug->boot(); }`,
    });
    expect(edge(db, 'go', 'App\\Plug::boot')?.confidence).toBe(0.9);
  });

  test('a global assigned through $GLOBALS keeps its readers on the ladder', async () => {
    // The write is recorded but types nothing (a `$plug` binding in that scope
    // would merge with the local of the same name), so both readers take the
    // name rungs exactly as they did before: here, two candidates.
    const { db } = await build({
      'src/Plug.php': `<?php class Plug { public function boot() {} }`,
      'src/Other.php': `<?php class Other { public function boot() {} }`,
      'plugin.php': `<?php function setup() { $GLOBALS['plug'] = new Plug(); $GLOBALS['plug']->boot(); }`,
      'src/go.php': `<?php function go() { global $plug; $plug->boot(); }`,
      'src/run.php': `<?php function run() { $GLOBALS['plug']->boot(); }`,
    });
    for (const receiver of ['$plug', "$GLOBALS['plug']"]) {
      const rows = db.db
        .query<{ meta: string; confidence: number }, [string]>(
          `SELECT meta, confidence FROM refs WHERE name = 'boot' AND receiver = ?`,
        )
        .all(receiver);
      for (const r of rows) expect(JSON.parse(r.meta).runtime).toBeUndefined();
    }
    // In the scope that wrote it, the element binding still types it.
    expect(edge(db, 'setup', 'Plug::boot')?.confidence).toBe(0.9);
  });

  test('a global assigned from a call keeps the name rungs', async () => {
    // A factory or a singleton accessor: the repository fills the global in,
    // even though no `new` says with what.
    const { db } = await build({
      'src/Plug.php': `<?php class Plug { public static function instance() {} public function boot() {} }`,
      'src/make.php': `<?php function make(): Plug { return new Plug(); }`,
      'a.php': `<?php function init() { global $plug; if ( ! $plug ) { $plug = make(); } }`,
      'b.php': `<?php $single = Plug::instance();`,
      'c.php': `<?php class Host { public function __construct() { $GLOBALS['host'] = $this; } public function boot() {} }`,
      'src/go.php': `<?php function go() { global $plug, $single, $host; $plug->boot(); $single->boot(); $host->boot(); }`,
    });
    for (const receiver of ['$plug', '$single', '$host']) {
      const r = memberRef(db, 'boot', receiver);
      expect(JSON.parse(r!.meta).runtime).toBeUndefined();
      expect(r?.qname).toBeTruthy();
    }
  });

  test("a Python global never takes another language's script global", async () => {
    const { db } = await build({
      'app.py': `class Store:
    def save(self): pass

store = Store()

def flush():
    global store
    store.save()
`,
      'legacy.js': `function Client() {}\nClient.prototype.save = function () {};\nvar store = new Client();\n`,
    });
    expect(edge(db, 'flush', 'Store.save')?.confidence).toBe(0.9);
  });

  test('a Python `global` reads the module-level assignment of its own file', async () => {
    const { db } = await build({
      'app.py': `class Store:
    def save(self): pass

store = Store()

def flush():
    global store
    store.save()
`,
    });
    expect(edge(db, 'flush', 'Store.save')?.confidence).toBe(0.9);
  });

  test('a $GLOBALS write does not retype a same-named local', async () => {
    const { db } = await build({
      'src/Plug.php': `<?php class Plug { public function boot() {} }`,
      'src/Local.php': `<?php class Local { public function boot() {} }`,
      'src/go.php': `<?php function go( Local $plug ) { $GLOBALS['plug'] = new Plug(); $plug->boot(); }`,
    });
    expect(edge(db, 'go', 'Local::boot')?.confidence).toBeGreaterThanOrEqual(0.9);
    expect(edge(db, 'go', 'Plug::boot')).toBeFalsy();
  });

  test('reference, compound and destructuring writes count as assignments', async () => {
    const { db } = await build({
      'src/Host.php': `<?php class Host {
	public function __construct() { global $host; $host =& $this; }
	public function boot() {}
}`,
      'src/list.php': `<?php function init() { global $pair; [ $pair, $unused ] = make_pair(); }`,
      'src/log.php': `<?php function log_it() { global $log; $log .= 'x'; }`,
      'src/go.php': `<?php function go() { global $host, $pair, $log; $host->boot(); $pair->boot(); $log->boot(); }`,
      'app.py': `class Store:
    def save(self): pass

def init():
    global store
    store, unused = make()

def flush():
    global store
    store.save()
`,
    });
    for (const receiver of ['$host', '$pair', '$log']) {
      expect(JSON.parse(memberRef(db, 'boot', receiver)!.meta).runtime).toBeUndefined();
    }
    expect(JSON.parse(memberRef(db, 'save', 'store')!.meta).runtime).toBeUndefined();
  });

  test('a nested callable does not inherit its parent’s global declarations', async () => {
    const { db } = await build({
      'src/Query.php': `<?php
class Query {
	public function prepare() {}
	public function run() {
		global $wpdb;
		add( function ( $wpdb ) { $wpdb = make(); } );
		return $wpdb->prepare( 'SELECT 1' );
	}
}
`,
      'app.py': `class Store:
    def save(self): pass

def outer():
    global store
    def inner():
        store = make()

def flush():
    global store
    store.save()
`,
    });
    expect(edge(db, 'Query::run', 'Query::prepare')).toBeFalsy();
    expect(edge(db, 'flush', 'Store.save')).toBeFalsy();
  });

  test('a variable read at file level is a global read', async () => {
    // A bootstrap file declaring a class and then running code at top level.
    const { db } = await build({
      'plugin.php': `<?php
class Query { public function prepare() {} public function boot() {} }
$wpdb->prepare( 'SELECT 1' );
foreach ( $queries as $query ) { $query->boot(); }
`,
    });
    const r = memberRef(db, 'prepare', '$wpdb');
    expect(r?.qname).toBeNull();
    expect(JSON.parse(r!.meta).runtime).toBe('$wpdb');
    // A loop variable is written by the loop, so it keeps the name rungs.
    expect(memberRef(db, 'boot', '$query')?.qname).toBe('Query::boot');
  });

  test('a $GLOBALS write does not retype an inferred local or an enclosing parameter', async () => {
    const { db } = await build({
      'src/Plug.php': `<?php class Plug { public function boot() {} }`,
      'src/Local.php': `<?php class Local { public function boot() {} }`,
      'src/make.php': `<?php function make_local(): Local { return new Local(); }`,
      'src/a.php': `<?php function a() { $plug = make_local(); $GLOBALS['plug'] = new Plug(); $plug->boot(); }`,
      'src/b.php': `<?php function b( Local $plug, $x ) { if ( $x instanceof Plug ) { $GLOBALS['plug'] = new Plug(); } $plug->boot(); }`,
    });
    expect(edge(db, 'a', 'Plug::boot')).toBeFalsy();
    expect(edge(db, 'b', 'Plug::boot')).toBeFalsy();
    expect(edge(db, 'b', 'Local::boot')?.confidence).toBeGreaterThanOrEqual(0.9);
  });

  test('a typed assignment in a nested callable does not type the outer global', async () => {
    const { db } = await build({
      'src/Query.php': `<?php
class Query {
	public function prepare() {}
	public function run() {
		global $wpdb;
		add( function ( $wpdb ) { $wpdb = new Query(); } );
		return $wpdb->prepare( 'SELECT 1' );
	}
}
`,
      'app.py': `class Store:
    def save(self): pass

def outer():
    global store
    def inner():
        store = Store()

def flush():
    global store
    store.save()
`,
    });
    expect(edge(db, 'Query::run', 'Query::prepare')).toBeFalsy();
    expect(edge(db, 'flush', 'Store.save')).toBeFalsy();
  });

  test('a Python for-loop target counts as a global write', async () => {
    const { db } = await build({
      'app.py': `class Store:
    def save(self): pass

def init():
    global store
    for store in make_stores():
        pass

def flush():
    global store
    store.save()
`,
    });
    expect(JSON.parse(memberRef(db, 'save', 'store')!.meta).runtime).toBeUndefined();
  });

  test('a Python global bound by any module-level binding form keeps the name rungs', async () => {
    const { db } = await build({
      'app.py': `import store_mod
from m import thing as aliased
if (walrus := make()): pass
with open() as handle: pass
try: pass
except E as err: pass
head, *rest = items
def fn(): pass
class Klass: pass

class Store:
    def save(self): pass

def flush():
    global store_mod, aliased, walrus, handle, err, rest, fn, Klass
    store_mod.save()
    aliased.save()
    walrus.save()
    handle.save()
    err.save()
    rest.save()
    fn.save()
    Klass.save()
`,
    });
    for (const receiver of ['store_mod', 'aliased', 'walrus', 'handle', 'err', 'rest', 'fn', 'Klass']) {
      expect(JSON.parse(memberRef(db, 'save', receiver)!.meta).runtime).toBeUndefined();
    }
  });

  test('a PHP global written only by an increment keeps the name rungs', async () => {
    const { db } = await build({
      'src/Query.php': `<?php class Query { public function boot() {} }`,
      'counter.php': `<?php $count++;`,
      'src/go.php': `<?php function go() { global $count; $count->boot(); }`,
    });
    expect(JSON.parse(memberRef(db, 'boot', '$count')!.meta).runtime).toBeUndefined();
  });

  test('an indexed or property loop target does not write the variables it reads', async () => {
    const { db } = await build({
      'src/Query.php': `<?php class Query { public function prepare() {} }`,
      'boot.php': `<?php
[ $a[ $i ], $b ] = pair();
foreach ( $xs as $arr[ $k ] ) {}
foreach ( $xs as $o->p ) {}
function seed() { [ $GLOBALS['x'] ] = one(); }
`,
      'src/go.php': `<?php function go() { global $a, $i, $arr, $k, $o, $x; $a->prepare(); $i->prepare(); $arr->prepare(); $k->prepare(); $o->prepare(); $x->prepare(); }`,
    });
    for (const receiver of ['$a', '$i', '$arr', '$k', '$o']) {
      expect(JSON.parse(memberRef(db, 'prepare', receiver)!.meta).runtime).toBe(receiver);
    }
    expect(JSON.parse(memberRef(db, 'prepare', '$x')!.meta).runtime).toBeUndefined();
  });

  test('an untyped write disagrees with a typed one', async () => {
    // `make()` may return anything: the global is not typed `Plug` on the
    // strength of the one statement that says so.
    const { db } = await build({
      'src/Plug.php': `<?php class Plug { public function boot() {} }`,
      'src/Other.php': `<?php class Other { public function boot() {} }`,
      'a.php': `<?php function init() { global $plug; $plug = make(); }`,
      'b.php': `<?php $plug = new Plug();`,
      'src/go.php': `<?php function go() { global $plug; $plug->boot(); }`,
      'app.py': `class Store:
    def save(self): pass

class Other:
    def save(self): pass

store = Store()

def init():
    global store
    store = make()

def flush():
    global store
    store.save()
`,
    });
    const php = memberRef(db, 'boot', '$plug');
    expect(php?.confidence).toBe(0.25);
    expect(JSON.parse(php!.meta).runtime).toBeUndefined();
    expect(memberRef(db, 'save', 'store')?.confidence).toBe(0.25);
  });

  test('a global declaration is not a write, and does not untype the global', async () => {
    const { db } = await build({
      'src/Plug.php': `<?php class Plug { public function boot() {} }`,
      'src/Other.php': `<?php class Other { public function boot() {} }`,
      'plugin.php': `<?php $plug = new Plug();`,
      'src/read.php': `<?php function read() { global $plug; return $plug; }`,
      'src/go.php': `<?php function go() { global $plug; $plug->boot(); }`,
    });
    expect(edge(db, 'go', 'Plug::boot')?.confidence).toBe(0.9);
  });

  test('an untyped parameter still takes the same-file rung', async () => {
    // The narrower rule is deliberate: a parameter is usually the caller's
    // own kind of object, and refusing the name rungs for every untyped
    // receiver was measured and rejected (see markTypedReceiverMisses).
    const { db } = await build({
      'src/Node.php': `<?php class Node { public function next() {} public function walk( $other ) { $other->next(); } }`,
    });
    expect(edge(db, 'Node::walk', 'Node::next')?.confidence).toBe(0.8);
  });
});
