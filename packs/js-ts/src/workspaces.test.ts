import { describe, test, afterEach } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { workspaceModuleMap } from './workspaces.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'sgr-workspaces-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

const find = (map: Awaited<ReturnType<typeof workspaceModuleMap>>, prefix: string) =>
  map.find((entry) => entry.prefix === prefix);

describe('workspace package resolution', () => {
  test('a package name maps to the file its exports name', async () => {
    const map = await workspaceModuleMap(
      tree({ 'packages/adw/package.json': { name: '@acme/adw', exports: { '.': './src/index.ts' } } }),
    );
    expect(find(map, '@acme/adw')?.directory).toBe('packages/adw/src/index.ts');
  });

  test('a subpath maps under the package, so @acme/adw/compiler is not a dependency', async () => {
    const map = await workspaceModuleMap(
      tree({ 'packages/adw/package.json': { name: '@acme/adw', exports: { '.': './src/index.ts' } } }),
    );
    expect(find(map, '@acme/adw/')?.directory).toBe('packages/adw/src/');
  });

  test('an exports wildcard says where subpaths live, when it says anything', async () => {
    const map = await workspaceModuleMap(
      tree({
        'pkg/package.json': { name: 'lib', exports: { '.': './index.js', './*': './lib/*.js' } },
      }),
    );
    expect(find(map, 'lib/')?.directory).toBe('pkg/lib/');
  });

  test('a package that only names single files maps each of them', async () => {
    const map = await workspaceModuleMap(
      tree({
        'shared/package.json': {
          name: '@acme/shared',
          exports: { './utils': './src/utils.ts', './internal/*': null },
        },
      }),
    );
    expect(map).toEqual([{ prefix: '@acme/shared/utils', directory: 'shared/src/utils.ts' }]);
  });

  test('conditional exports are walked to the path a bundler would take', async () => {
    const map = await workspaceModuleMap(
      tree({
        'pkg/package.json': {
          name: 'lib',
          exports: { '.': { types: './dist/index.d.ts', import: './src/index.ts' } },
        },
      }),
    );
    // `types` names a declaration of the entry, not the entry.
    expect(find(map, 'lib')?.directory).toBe('pkg/src/index.ts');
  });

  test('condition-only exports are shorthand for the root subpath', async () => {
    const map = await workspaceModuleMap(
      tree({ 'pkg/package.json': { name: 'lib', exports: { import: './src/index.ts' } } }),
    );
    expect(find(map, 'lib')?.directory).toBe('pkg/src/index.ts');
  });

  test('module and main answer when exports does not', async () => {
    const map = await workspaceModuleMap(
      tree({
        'a/package.json': { name: 'a', module: './src/a.ts' },
        'b/package.json': { name: 'b', main: 'lib/b.js' },
      }),
    );
    expect(find(map, 'a')?.directory).toBe('a/src/a.ts');
    expect(find(map, 'b')?.directory).toBe('b/lib/b.js');
  });

  test('no sourceRoot, because a workspace package is imported from other subtrees', async () => {
    const map = await workspaceModuleMap(
      tree({ 'packages/adw/package.json': { name: '@acme/adw', main: './src/index.ts' } }),
    );
    expect(find(map, '@acme/adw')?.sourceRoot).toBeUndefined();
  });

  test('a package that points at its build is also looked up in src', async () => {
    const map = await workspaceModuleMap(
      tree({ 'packages/data/package.json': { name: '@acme/data', main: 'build/index.cjs' } }),
    );
    expect(map.filter((m) => m.prefix === '@acme/data').map((m) => m.directory)).toEqual([
      'packages/data/build/index.cjs',
      'packages/data/src/index.cjs',
    ]);
  });

  test('a dependency inside node_modules is not this repository', async () => {
    const map = await workspaceModuleMap(
      tree({ 'node_modules/left-pad/package.json': { name: 'left-pad', main: './index.js' } }),
    );
    expect(find(map, 'left-pad')).toBeUndefined();
  });

  test('a package with no name or no entry point contributes nothing', async () => {
    const map = await workspaceModuleMap(
      tree({
        'a/package.json': { private: true, workspaces: ['packages/*'] },
        'b/package.json': { name: 'b' },
      }),
    );
    expect(map).toHaveLength(0);
  });

  test('a package.json that does not parse is skipped, not fatal', async () => {
    const map = await workspaceModuleMap(
      tree({ 'a/package.json': '{ not json', 'b/package.json': { name: 'b', main: './b.ts' } }),
    );
    expect(find(map, 'b')?.directory).toBe('b/b.ts');
  });
});
