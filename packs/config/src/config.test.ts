import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GraphDb } from '@saguri/core';
import { runConfigPass } from './index.ts';

function fixture(
  manifests: Record<string, unknown>,
  check: (db: GraphDb, report: ReturnType<typeof runConfigPass>) => void,
) {
  const root = mkdtempSync(join(tmpdir(), 'saguri-config-'));
  const db = GraphDb.open({ root, path: ':memory:' });
  try {
    for (const [path, data] of Object.entries(manifests)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), typeof data === 'string' ? data : JSON.stringify(data));
      db.db.run('INSERT INTO files(path,lang,content_hash,size,indexed_at) VALUES(?,NULL,?,0,0)', [
        path,
        'hash',
      ]);
    }
    check(db, runConfigPass(db, root));
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}
const packages = (db: GraphDb) =>
  (
    db.db.prepare("SELECT name FROM entities WHERE kind='package' ORDER BY name").all() as { name: string }[]
  ).map((r) => r.name);
const dependencies = (db: GraphDb) =>
  db.db
    .prepare(
      "SELECT en.name,e.meta,m.name manifest FROM edges e JOIN entities en ON en.id=e.dst JOIN entities m ON m.id=e.src WHERE e.type='config:depends_on' ORDER BY m.name,en.name",
    )
    .all() as { name: string; meta: string; manifest: string }[];

test('npm v1 recursively extracts scoped dependencies and multiple installed versions', () => {
  fixture(
    {
      'package-lock.json': {
        lockfileVersion: 1,
        dependencies: {
          alpha: {
            version: '1.0.0',
            dependencies: { '@scope/nested': { version: '2.1.0' }, alpha: { version: '0.9.0' } },
          },
          beta: { version: '3.0.0', dependencies: { '@scope/nested': { version: '2.1.0' } } },
        },
      },
    },
    (db, report) => {
      assert.deepEqual(report.notes, []);
      assert.deepEqual(packages(db), ['@scope/nested@2.1.0', 'alpha@0.9.0', 'alpha@1.0.0', 'beta@3.0.0']);
      const nested = JSON.parse(dependencies(db).find((r) => r.name === '@scope/nested@2.1.0')!.meta);
      assert.equal(nested.resolved_version, '2.1.0');
      assert.equal(nested.declared_range, null);
      assert.deepEqual(nested.installation_paths, [
        'node_modules/alpha/node_modules/@scope/nested',
        'node_modules/beta/node_modules/@scope/nested',
      ]);
    },
  );
});

for (const lockfileVersion of [2, 3])
  test(`npm v${lockfileVersion} package maps include nested versions and workspace links`, () => {
    fixture(
      {
        'nested/package-lock.json': {
          lockfileVersion,
          packages: {
            '': {
              name: 'application',
              version: '1.0.0',
              dependencies: { alpha: '^2.0.0', '@scope/local': 'file:packages/local' },
            },
            'node_modules/alpha': { version: '2.1.0' },
            'node_modules/alpha/node_modules/alpha': { version: '1.0.0' },
            'packages/local': { name: '@scope/local', version: '0.2.0' },
            'node_modules/@scope/local': { resolved: 'packages/local', link: true },
          },
          dependencies: { alpha: { version: 'not-used' } },
        },
      },
      (db, report) => {
        assert.deepEqual(report.notes, []);
        assert.deepEqual(packages(db), ['@scope/local@0.2.0', 'alpha@1.0.0', 'alpha@2.1.0']);
        const alpha = JSON.parse(dependencies(db).find((r) => r.name === 'alpha@2.1.0')!.meta);
        assert.equal(alpha.declared_range, '^2.0.0');
        assert.equal(alpha.resolved_version, '2.1.0');
        const local = JSON.parse(dependencies(db).find((r) => r.name === '@scope/local@0.2.0')!.meta);
        assert.equal(local.link, true);
        assert.equal(local.declared_range, 'file:packages/local');
        assert.ok(
          local.installations.some((install: any) => install.link && install.workspace === 'packages/local'),
        );
        assert.ok(!packages(db).some((name) => name.includes('[object Object]')));
      },
    );
  });

test('unversioned workspaces retain honest null versions and alias installation names', () => {
  fixture(
    {
      'package-lock.json': {
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { local: 'file:packages/local', alias: 'npm:real@^1.0.0' } },
          'node_modules/local': { resolved: 'packages/local', link: true },
          'packages/local': { name: 'local' },
          'node_modules/alias': { name: 'real', version: '1.2.0' },
        },
      },
    },
    (db, report) => {
      assert.deepEqual(report.notes, []);
      assert.deepEqual(packages(db), ['local', 'real@1.2.0']);
      assert.equal(
        JSON.parse(
          (db.db.prepare("SELECT meta FROM entities WHERE name='local'").get() as { meta: string }).meta,
        ).version,
        null,
      );
      const alias = JSON.parse(dependencies(db).find((r) => r.name === 'real@1.2.0')!.meta);
      assert.equal(alias.declared_range, 'npm:real@^1.0.0');
      assert.equal(alias.installation_name, 'alias');
    },
  );
});

test('declared ranges remain distinct from lockfile resolved versions and Composer includes dev packages', () => {
  fixture(
    {
      'package.json': { dependencies: { alpha: '^2.0.0' }, devDependencies: { beta: '~1.0' } },
      'package-lock.json': {
        lockfileVersion: 3,
        packages: { '': { dependencies: { alpha: '^2.0.0' } }, 'node_modules/alpha': { version: '2.1.0' } },
      },
      'composer.json': { require: { 'vendor/lib': '^4.0' }, 'require-dev': { 'vendor/test': '^2.0' } },
      'composer.lock': {
        packages: [{ name: 'vendor/lib', version: '4.2.0' }],
        'packages-dev': [{ name: 'vendor/test', version: '2.3.0' }],
      },
    },
    (db, report) => {
      assert.deepEqual(report.notes, []);
      assert.ok(packages(db).includes('vendor/test@2.3.0'));
      const declared = dependencies(db).find(
        (r) => r.manifest === 'package.json' && r.name === 'alpha@^2.0.0',
      )!;
      assert.deepEqual(
        { ...JSON.parse(declared.meta) },
        {
          source: 'package.json',
          declared_range: '^2.0.0',
          resolved_version: null,
          installation_paths: [],
          installations: [],
          dependency_types: ['dependencies'],
        },
      );
      assert.equal(JSON.parse(dependencies(db).find((r) => r.name === 'vendor/test@2.3.0')!.meta).dev, true);
    },
  );
});

test('malformed recognized manifests yield structured visible diagnostics without bogus versions', () => {
  fixture(
    {
      'package.json': '{bad',
      'composer.lock': { packages: {} },
      'package-lock.json': { lockfileVersion: 1, dependencies: { alpha: { resolved: 'url' } } },
    },
    (db, report) => {
      assert.equal(report.diagnostics.length, 3);
      assert.ok(report.diagnostics.every((d) => d.code === 'manifest_parse' && d.path && d.message));
      assert.ok(report.notes.every((note) => note.startsWith('[config:manifest_parse]')));
      assert.deepEqual(packages(db), []);
    },
  );
});
