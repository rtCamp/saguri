import { glob, readFile } from 'node:fs/promises';
/**
 * Workspace packages, from the repository's own package.json files.
 *
 * `import { canonicalJson } from '@acme/adw'` inside a bun/npm/pnpm/yarn
 * monorepo is first-party code, and nothing in tsconfig says so: the repository
 * writes it down in `packages/adw/package.json` as a `name` and an `exports`
 * entry instead. Without this the specifier's leading segment matches no
 * directory in the index, so it reads as a dependency, the reference comes off
 * the ladder, and every cross-package edge in the repository is lost. Measured
 * on one 19-package workspace: 657 first-party references classified as
 * external, and 120 cross-package call edges missing.
 *
 * This is the JS/TS half of what composer.json's PSR-4 map already does for PHP.
 *
 * Every package.json in the tree is read rather than only the members the root
 * lists, because the same question has four spellings -- `workspaces` in
 * package.json, `pnpm-workspace.yaml`, tsconfig `references`, or nothing at all
 * in a repo whose packages are simply present. A package.json that declares a
 * name and an entry point answers all four. `node_modules/` is not walked: a
 * dependency's own name does not make it first-party.
 *
 * Two mappings per package, because a specifier has two shapes. The bare name
 * names the entry file exactly (`@acme/adw` -> `packages/adw/src/index.ts`,
 * from there the barrel is followed to whichever file declares the name). A
 * subpath names a file under the package (`@acme/adw/compiler`), and the
 * directory it is relative to is what `exports` says for `./*` when it says
 * anything, or the entry file's own directory when it does not. Both are exact
 * lookups against indexed paths downstream, so a mapping that guesses wrong
 * matches nothing rather than answering wrongly.
 */
import type { ModuleMapping } from '@saguri/registry';

interface PackageJson {
  name?: string;
  main?: string;
  module?: string;
  exports?: unknown;
}

/** Directories that are never this repository's own packages. */
const SKIP = /(^|\/)(node_modules|vendor|dist|build|out|\.saguri|graphify-out|\.git|\.next|coverage)(\/|$)/;

/**
 * Condition keys, in the order a bundler would try them. `types` last: it names
 * a `.d.ts`, which is a declaration of the entry rather than the entry.
 */
const CONDITIONS = ['import', 'module', 'bun', 'node', 'default', 'require', 'types'] as const;

export async function workspaceModuleMap(root: string): Promise<ModuleMapping[]> {
  const out: ModuleMapping[] = [];

  const paths: string[] = [];
  const pattern = '**/package.json';
  for await (const path of glob(pattern, { cwd: root, exclude: (path) => SKIP.test(path) })) {
    if (!SKIP.test(path)) paths.push(path);
  }

  for (const relative of paths.sort()) {
    // Everything a package.json says is relative to its own directory.
    const base = relative.includes('/') ? `${relative.slice(0, relative.lastIndexOf('/'))}/` : '';

    let parsed: PackageJson;
    try {
      parsed = JSON.parse(await readFile(`${root}/${relative}`, 'utf8')) as PackageJson;
    } catch {
      // A package.json that does not parse is the repository's problem, not a
      // reason to fail the index.
      continue;
    }

    const name = parsed.name?.trim();
    if (!name) continue;

    // `"./utils": "./src/utils.ts"`: a file named one by one, often with no entry point at all.
    if (parsed.exports !== null && typeof parsed.exports === 'object') {
      for (const key of Object.keys(parsed.exports)) {
        const file = /^\.\/[^*]+$/.test(key) ? normaliseFile(condition(subpath(parsed.exports, key))) : null;
        if (file !== null) out.push({ prefix: `${name}${key.slice(1)}`, directory: `${base}${file}` });
      }
    }

    const entry = entryPoint(parsed);
    if (entry === null) continue;

    // No sourceRoot: a workspace package is imported from *other* subtrees, and
    // a sourceRoot is a filter on the importing file. Setting it to the package
    // directory would reject every cross-package import -- the only kind there
    // is.
    out.push({ prefix: name, directory: `${base}${entry}` });
    // A published package points at its build, which the repository does not hold: `build/index.js` is made from `src/index.ts`.
    if (/^(?!src\/)[^/]+\//.test(entry))
      out.push({ prefix: name, directory: `${base}${entry.replace(/^[^/]+/, 'src')}` });

    const directory = subpathDirectory(parsed) ?? directoryOf(entry);
    out.push({ prefix: `${name}/`, directory: `${base}${directory}` });
  }

  return out;
}

/** The file the bare package name names: `exports['.']`, else module, else main. */
function entryPoint(parsed: PackageJson): string | null {
  const exported = condition(subpath(parsed.exports, '.'));
  for (const candidate of [exported, parsed.module, parsed.main]) {
    const normalised = normaliseFile(candidate);
    if (normalised !== null) return normalised;
  }
  return null;
}

/** What `exports` maps `./*` to, when it maps it to anything. */
function subpathDirectory(parsed: PackageJson): string | null {
  for (const key of ['./*', './*.js', './*.ts']) {
    const target = condition(subpath(parsed.exports, key));
    if (typeof target !== 'string') continue;
    const star = target.indexOf('*');
    if (star < 0) continue;
    return normaliseDirectory(target.slice(0, star));
  }
  return null;
}

/** One entry out of an `exports` map, which may be a bare string for `.`. */
function subpath(exports: unknown, key: string): unknown {
  if (typeof exports === 'string') return key === '.' ? exports : undefined;
  if (exports === null || typeof exports !== 'object') return undefined;
  const record = exports as Record<string, unknown>;
  // An `exports` whose keys are conditions rather than subpaths is shorthand
  // for `.` -- `{ "import": "./x.js" }` and `{ ".": { ... } }` mean the same.
  if (key === '.' && !Object.keys(record).some((k) => k.startsWith('.'))) return record;
  return record[key];
}

/** Walk conditional exports down to the first string a bundler would take. */
function condition(target: unknown, depth = 0): string | undefined {
  if (typeof target === 'string') return target;
  if (target === null || typeof target !== 'object' || depth > 4) return undefined;
  // An array is a fallback list: the first entry that yields a path wins.
  if (Array.isArray(target)) {
    for (const entry of target) {
      const found = condition(entry, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = target as Record<string, unknown>;
  for (const key of CONDITIONS) {
    if (!(key in record)) continue;
    const found = condition(record[key], depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** `./src/index.ts` and `src/index.ts` both name the same file. */
function normaliseFile(path: string | undefined): string | null {
  if (typeof path !== 'string') return null;
  const trimmed = path.replace(/^\.\//, '').replace(/^\//, '').trim();
  // A wildcard is a subpath pattern, not an entry point, and `.` is a directory.
  if (trimmed === '' || trimmed === '.' || trimmed.includes('*')) return null;
  return trimmed;
}

function normaliseDirectory(directory: string): string {
  const trimmed = directory.replace(/^\.\//, '').replace(/^\//, '').replace(/\/+$/, '');
  return trimmed === '' || trimmed === '.' ? '' : `${trimmed}/`;
}

/** The directory a subpath is relative to, when `exports` does not say. */
function directoryOf(entry: string): string {
  return entry.includes('/') ? entry.slice(0, entry.lastIndexOf('/') + 1) : '';
}
