import { describe, test, afterEach } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { pythonModuleMap } from './packages.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(paths: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'sgr-pypkg-'));
  dirs.push(root);
  for (const p of paths) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), '');
  }
  return root;
}

const find = (map: Awaited<ReturnType<typeof pythonModuleMap>>, prefix: string) =>
  map.find((e) => e.prefix === prefix);

describe('python package roots', () => {
  test('a src layout maps the package name to the directory below src', async () => {
    const map = await pythonModuleMap(tree(['src/requests/__init__.py', 'src/requests/api.py']));
    expect(find(map, 'requests')?.directory).toBe('src/requests');
    expect(find(map, 'requests.')?.directory).toBe('src/requests/');
  });

  test('the dotted prefix comes first, so the more specific mapping decides', async () => {
    const map = await pythonModuleMap(tree(['src/requests/__init__.py']));
    expect(map.map((e) => e.prefix)).toEqual(['requests.', 'requests']);
  });

  test('a flat layout works the same way', async () => {
    const map = await pythonModuleMap(tree(['fastapi/__init__.py', 'fastapi/routing.py']));
    expect(find(map, 'fastapi')?.directory).toBe('fastapi');
  });

  test('a subpackage is reached through its parent, not mapped on its own', async () => {
    const map = await pythonModuleMap(
      tree(['src/requests/__init__.py', 'src/requests/compat/__init__.py']),
    );
    expect(find(map, 'compat')).toBeUndefined();
    expect(find(map, 'requests')).toBeTruthy();
  });

  test('a name two directories both claim is left out rather than guessed', async () => {
    const map = await pythonModuleMap(tree(['src/app/__init__.py', 'examples/app/__init__.py']));
    expect(find(map, 'app')).toBeUndefined();
  });

  test('a vendored package is not this repository', async () => {
    const map = await pythonModuleMap(
      tree(['.venv/lib/python3.12/site-packages/click/__init__.py', 'src/mine/__init__.py']),
    );
    expect(find(map, 'click')).toBeUndefined();
    expect(find(map, 'mine')).toBeTruthy();
  });

  test('a tree with no __init__.py contributes nothing', async () => {
    expect(await pythonModuleMap(tree(['src/script.py']))).toHaveLength(0);
  });
});
