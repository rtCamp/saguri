import { glob, readFile } from 'node:fs/promises';
/**
 * Python package roots, from where the repository put its `__init__.py` files.
 *
 * `import requests` inside psf/requests names `src/requests/`, because the
 * project uses a src layout -- the package root is a directory below the
 * repository root, and the specifier's leading segment therefore matches no
 * top-level directory in the index. Without this the module reads as a
 * dependency: 371 references named `requests`, `requests.utils` and
 * `requests.structures` filed as external, in a repository that *is* requests.
 *
 * The evidence is the tree rather than pyproject.toml, because the tree is where
 * the answer is unambiguous. `[tool.setuptools.packages.find] where = ["src"]`
 * says the same thing, but so do poetry's `packages`, hatch's `sources`, a
 * setup.py `package_dir`, and a repository that declares nothing at all and
 * simply has the directory -- and every one of those is a different parser for a
 * fact that `src/requests/__init__.py` already states. A directory holding
 * `__init__.py` is a package; the directory holding *it* is a package root.
 *
 * PEP 420 namespace packages have no `__init__.py` and are not found this way.
 * That costs a missed link rather than a wrong one, which is the direction to be
 * wrong in.
 *
 * A name that two directories both claim is left out entirely. `src/app/` and
 * `tests/app/` are two different `app`s, and a resolver that picks one is
 * guessing -- the same rule the rungs below the import test already follow.
 *
 * This is the Python member of a family: composer.json's PSR-4 for PHP,
 * package.json workspaces for JS/TS, and this.
 */
import type { ModuleMapping } from '@saguri/registry';

/** Directories that are never this repository's own packages. */
const SKIP =
  /(^|\/)(node_modules|vendor|dist|build|\.saguri|graphify-out|\.git|\.venv|venv|site-packages|third_party|\.tox|\.eggs)(\/|$)/;

export async function pythonModuleMap(root: string): Promise<ModuleMapping[]> {
  const packageDirs = new Set<string>();

  const pattern = '**/__init__.py';
  for await (const path of glob(pattern, { cwd: root, exclude: (path) => SKIP.test(path) })) {
    if (SKIP.test(path)) continue;
    packageDirs.add(path.slice(0, path.lastIndexOf('/') === -1 ? 0 : path.lastIndexOf('/')));
  }

  // A package whose parent is also a package is a subpackage: `requests.compat`
  // is reached through `requests`, and mapping it separately would claim that
  // `import compat` means something.
  const byName = new Map<string, string[]>();
  for (const directory of packageDirs) {
    const parent = directory.includes('/') ? directory.slice(0, directory.lastIndexOf('/')) : '';
    if (packageDirs.has(parent)) continue;
    const name = directory.includes('/') ? directory.slice(directory.lastIndexOf('/') + 1) : directory;
    if (!name) continue;
    byName.set(name, [...(byName.get(name) ?? []), directory]);
  }

  const out: ModuleMapping[] = [];
  for (const [name, directories] of [...byName].sort()) {
    if (directories.length !== 1) continue;
    const directory = directories[0]!;
    // The dotted prefix first: it is the more specific of the two, and the
    // first match is what decides whether a module is first-party.
    out.push({ prefix: `${name}.`, directory: `${directory}/` });
    out.push({ prefix: name, directory });
  }
  return out;
}
