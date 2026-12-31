import { describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';

import { GraphDb } from './db.ts';
import { MIGRATIONS, SCHEMA_VERSION } from './schema.ts';
import { entityId, fileContentHash, symbolId } from './ids.ts';
import { Database } from './sqlite.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const open = () => GraphDb.open({ path: ':memory:', root: '/tmp/saguri-test' });

describe('schema', () => {
  test('migrations are sequential and append-only', () => {
    MIGRATIONS.forEach((m, i) => expect(m.version).toBe(i + 1));
    expect(SCHEMA_VERSION).toBe(MIGRATIONS.length);
  });

  test('migrating brings user_version to SCHEMA_VERSION', () => {
    const db = open();
    expect(db.userVersion()).toBe(SCHEMA_VERSION);
    db.close();
  });

  test('migrate is idempotent', () => {
    const db = open();
    db.migrate();
    db.migrate();
    expect(db.userVersion()).toBe(SCHEMA_VERSION);
    db.close();
  });

  test('migration 12 preserves v11 flows and diagnostic records cascade on deletion', () => {
    const root = mkdtempSync(join(tmpdir(), 'saguri-schema-'));
    const path = join(root, 'graph.sqlite');
    const legacy = new Database(path);
    try {
      for (const migration of MIGRATIONS.filter((migration) => migration.version <= 11))
        legacy.exec(migration.sql);
      legacy.exec('PRAGMA user_version = 11');
      legacy.run("INSERT INTO flows VALUES('flow','entry','listener','fingerprint')");
    } finally {
      legacy.close();
    }
    const db = GraphDb.open({ root, path });
    try {
      assert.equal(db.userVersion(), SCHEMA_VERSION);
      assert.equal(
        (db.db.prepare("SELECT fingerprint FROM flows WHERE id='flow'").get() as { fingerprint: string })
          .fingerprint,
        'fingerprint',
      );
      db.db.run("INSERT INTO flow_diagnostics VALUES('flow','{}')");
      db.db.run("DELETE FROM flows WHERE id='flow'");
      assert.equal((db.db.prepare('SELECT count(*) n FROM flow_diagnostics').get() as { n: number }).n, 0);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('every declared table exists', () => {
    const db = open();
    const tables = new Set(
      db.db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => r.name),
    );
    for (const t of [
      'meta',
      'files',
      'scopes',
      'symbols',
      'bindings',
      'refs',
      'edges',
      'entities',
      'deps',
      'symbol_fts',
    ]) {
      expect(tables.has(t)).toBe(true);
    }
    db.close();
  });

  test('migration 13 preserves old clusters, marks them stale, and cascades quality', () => {
    const root = mkdtempSync(join(tmpdir(), 'saguri-quality-schema-')),
      path = join(root, 'graph.sqlite');
    const legacy = new Database(path);
    try {
      for (const migration of MIGRATIONS.filter((migration) => migration.version <= 12))
        legacy.exec(migration.sql);
      legacy.exec('PRAGMA user_version = 12');
      legacy.run("INSERT INTO clusters VALUES('family','family','[]','old')");
      legacy.run("INSERT INTO meta VALUES('clusters_stale','false')");
    } finally {
      legacy.close();
    }
    const db = GraphDb.open({ root, path });
    try {
      assert.equal(db.getMeta('clusters_stale'), 'true');
      assert.equal(
        (db.db.prepare("SELECT fingerprint FROM clusters WHERE id='family'").get() as { fingerprint: string })
          .fingerprint,
        'old',
      );
      db.db.run("INSERT INTO cluster_quality VALUES('family','{}')");
      db.db.run("DELETE FROM clusters WHERE id='family'");
      assert.equal((db.db.prepare('SELECT count(*) n FROM cluster_quality').get() as { n: number }).n, 0);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('traversal indexes are composite on (endpoint, type)', () => {
    const db = open();
    const sql = db.db
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name LIKE 'idx_edges%'",
      )
      .all()
      .map((r) => r.sql)
      .join('\n');
    expect(sql).toContain('src, type');
    expect(sql).toContain('dst, type');
    db.close();
  });

  test('deleting a file cascades to its symbols', () => {
    const db = open();
    db.db.run(
      "INSERT INTO files (id, path, lang, content_hash, size, indexed_at) VALUES (1, 'a.php', 'php', 'h', 10, 0)",
    );
    db.db.run(
      "INSERT INTO symbols (id, file_id, kind, name, qname, lang, line_start, line_end, col_start, col_end, off_start, off_end) VALUES ('s1', 1, 'function', 'f', 'f', 'php', 1, 2, 0, 1, 0, 5)",
    );
    db.db.run('DELETE FROM files WHERE id = 1');
    const count = db.db.query<{ c: number }, []>('SELECT count(*) c FROM symbols').get();
    expect(count?.c).toBe(0);
    db.close();
  });

  test('rejects a database newer than this build', () => {
    const db = open();
    db.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    expect(() => db.migrate()).toThrow(/schema version/);
    db.close();
  });
});

describe('meta', () => {
  test('set then get round-trips, and upserts', () => {
    const db = open();
    db.setMeta('k', 'one');
    expect(db.getMeta('k')).toBe('one');
    db.setMeta('k', 'two');
    expect(db.getMeta('k')).toBe('two');
    expect(db.getMeta('absent')).toBeNull();
    db.close();
  });
});

describe('ids', () => {
  test('symbol ids are stable and independent of position', () => {
    expect(symbolId('php', 'a.php', 'Foo\\Bar::baz')).toBe(symbolId('php', 'a.php', 'Foo\\Bar::baz'));
    expect(symbolId('php', 'a.php', 'Foo\\Bar::baz')).toHaveLength(16);
  });

  test('language, path, qname, and discriminator each change the id', () => {
    const base = symbolId('php', 'a.php', 'Foo::bar');
    expect(symbolId('python', 'a.php', 'Foo::bar')).not.toBe(base);
    expect(symbolId('php', 'b.php', 'Foo::bar')).not.toBe(base);
    expect(symbolId('php', 'a.php', 'Foo::baz')).not.toBe(base);
    expect(symbolId('php', 'a.php', 'Foo::bar', '1')).not.toBe(base);
  });

  test('the same declaration in two files is two symbols', () => {
    // WordPress defines maybe_create_table in two files. Collapsing them makes
    // the owning file depend on index order, and edges flip on re-index.
    expect(symbolId('php', 'x.php', 'maybe_create_table')).not.toBe(
      symbolId('php', 'y.php', 'maybe_create_table'),
    );
  });

  test('entity ids are namespaced by framework, so same-named events cannot collide', () => {
    // Keying event nodes on a bare name would make these collide.
    expect(entityId('wordpress', 'action', 'init')).not.toBe(entityId('js', 'event', 'init'));
  });

  test('content hash is deterministic and differs on change', () => {
    expect(fileContentHash('abc')).toBe(fileContentHash('abc'));
    expect(fileContentHash('abc')).not.toBe(fileContentHash('abd'));
  });
});

import { scanSecrets as scanSecretsForTest } from './secrets.ts';
import { createHash as createHashForTest } from 'node:crypto';
test('scanSecrets accepts a file embedded as one very long string next to a short value', () => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const long = alphabet.repeat(1000);
  const short = [...alphabet].reverse().join('');
  expect(scanSecretsForTest(`a = "${long}";`).source).toMatch(/^a = "secret:sha256:\w{16}";$/);
  expect(scanSecretsForTest(`a = "${long}"; b = "${short}";`).source).toMatch(
    /^a = "secret:sha256:\w{16}"; b = "secret:sha256:\w{16}";$/,
  );
});

test('scanSecrets replaces many distinct values in one pass, longest first', () => {
  const hashes = Array.from(
    { length: 300 },
    (_, i) => `sha512-${createHashForTest('sha512').update(String(i)).digest('base64')}`,
  );
  const source = hashes.map((hash) => `"integrity": "${hash}"`).join(',\n');
  const { source: scanned, fingerprints } = scanSecretsForTest(source);
  expect(fingerprints.length).toBe(300);
  for (const hash of hashes) expect(scanned.includes(hash)).toBe(false);
  expect(scanned.split('secret:sha256:').length - 1).toBe(300);
});

test('scanSecrets keeps long class and hook names, and still hides random tokens', () => {
  const kept = `'REST_API_V2_Endpoint_Newsletter_Categories_Subscriptions'; 'acf/fields/post_object/query/key=field_5f4f109648250';`;
  expect(scanSecretsForTest(kept).source).toBe(kept);
  const hidden = [
    'live_9aF3kQ7ZxT1mB8vR2nY6wE4cU0pLsDgH',
    'app/fields/token=prod_Zx81kQ_5f4f109648250',
    ...Array.from({ length: 2000 }, (_, i) =>
      createHashForTest('sha512').update(String(i)).digest('base64url'),
    ),
  ];
  expect(hidden.filter((value) => scanSecretsForTest(`'${value}'`).fingerprints.length === 0)).toEqual([]);
});
