import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';
import { AmbiguousSymbolError, lookupCandidates, namedEntityWiring, resolveSymbol } from './index.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-lookup-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  const db = GraphDb.open({ path: ':memory:', root });
  await index({ root, db, registry: buildRegistry() });
  resolve({ db });
  return db;
}

const PHP = `<?php
namespace Acme\\Cron;
abstract class Base { public function boot() {} }
final class Job extends Base { public function run() {} public static function get_slug() { return 'job'; } }
final class Command { public function run() {} public static function get_slug() { return 'cmd'; } }
`;
const JS = `const run = 1;\nexport default run;\n`;

describe('symbol lookup', () => {
  test('a qualified-name tail selects one member', async () => {
    const db = await build({ 'jobs.php': PHP, 'tool.js': JS });
    const qnames = (name: string) => lookupCandidates(db, name).map((c) => c.qname);
    expect(qnames('Job::run')).toEqual(['Acme\\Cron\\Job::run']);
    expect(qnames('Cron\\Job::run')).toEqual(['Acme\\Cron\\Job::run']);
    expect(qnames('Job.run')).toEqual(['Acme\\Cron\\Job::run']);
  });

  test('Class::member finds a member the class inherits', async () => {
    const db = await build({ 'jobs.php': PHP });
    expect(lookupCandidates(db, 'Job::boot').map((c) => c.qname)).toEqual(['Acme\\Cron\\Base::boot']);
  });

  test('a bare name prefers methods to a same-named JS local, and lists real ambiguity', async () => {
    const db = await build({ 'jobs.php': PHP, 'tool.js': JS });
    expect(lookupCandidates(db, 'run').map((c) => c.kind)).toEqual(['method', 'method']);
    let error: unknown;
    try {
      resolveSymbol(db, 'get_slug');
    } catch (caught) {
      error = caught;
    }
    expect(error instanceof AmbiguousSymbolError).toBe(true);
    expect((error as AmbiguousSymbolError).exitCode).toBe(3);
    expect((error as AmbiguousSymbolError).candidates.map((c) => c.qname)).toEqual([
      'Acme\\Cron\\Command::get_slug',
      'Acme\\Cron\\Job::get_slug',
    ]);
  });
});

test('entity names in a query are trimmed of punctuation in linear time', () => {
  const db = GraphDb.open({ path: ':memory:' });
  try {
    db.db.run("INSERT INTO entities(id,framework,kind,name) VALUES('e1','wordpress','block','acme/card')");
    expect(namedEntityWiring(db, 'where is "acme/card"? rendered').map((e) => e.name)).toEqual(['acme/card']);
    const started = performance.now();
    namedEntityWiring(db, `a${'^'.repeat(100_000)}a`);
    expect(performance.now() - started < 1000).toBe(true);
  } finally {
    db.close();
  }
});
