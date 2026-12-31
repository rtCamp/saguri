import { describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';

import { CONSTRUCTS, runSingletonPass } from './loaders.ts';

/** `caller > constructor` for each class built through a shared static method. */
async function built(source: string): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), 'sgr-php-singletons-'));
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    writeFileSync(join(root, 'main.php'), `<?php\n${source}`);
    await index({ root, db, registry: buildRegistry() });
    resolve({ db });
    runSingletonPass(db);
    return (
      db.db
        .prepare(
          `SELECT s.qname || ' > ' || d.qname AS link FROM edges e JOIN symbols s ON s.id = e.src JOIN symbols d ON d.id = e.dst
      WHERE e.type = ? ORDER BY link`,
        )
        .all(CONSTRUCTS) as { link: string }[]
    ).map((row) => row.link);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

describe('a shared method that builds the class it is called on', () => {
  test('new static in a trait or a base class, reached from the caller', async () => {
    expect(
      await built(`
trait Singleton { public static function get_instance() { static $i; return $i ??= new static(); } }
abstract class Base { public static function create() { return new static(); } }
class A { use Singleton; protected function __construct() {} }
class D extends Base { public function __construct() {} }
class Child extends A {}
function boot() { A::get_instance(); D::create(); }
function boot_child() { Child::get_instance(); }`),
    ).toEqual(['boot > A::__construct', 'boot > D::__construct', 'boot_child > A::__construct']);
  });

  test('a method that builds something else, or nothing, adds no edge', async () => {
    expect(
      await built(`
trait Lookup { public static function get_instance() { return self::$items[ static::class ]; } }
abstract class Base { public static function create() { return new self(); } }
class A { use Lookup; public function __construct() {} }
class B extends Base { public function __construct() {} }
class Plain { use Maker; }
trait Maker { public static function make() { return new static(); } }
function boot() { A::get_instance(); B::create(); Plain::make(); }`),
    ).toEqual([]);
  });
});
