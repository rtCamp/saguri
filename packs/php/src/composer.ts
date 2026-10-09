import { glob, readFile } from 'node:fs/promises';
/**
 * PSR-4 autoload prefixes, from the repository's own composer.json.
 *
 * Prototype has no PSR-4 support at all, which is the stated reason `use Foo\Bar;`
 * never resolves there. Here it answers a narrower question: whether a namespace
 * prefix names first-party code. `use App\Models\User` in a repository whose
 * composer.json maps `App\` to `src/` is not a call into a dependency, however
 * unlike a directory the prefix looks -- and every rung below the import test
 * matches on a bare name, so getting that wrong is expensive.
 *
 * Every composer.json in the tree is read, because a monorepo declares its
 * autoload map per package. `vendor/` is not walked: a dependency's own autoload
 * map does not make its namespaces first-party to this repository.
 */
import type { ModuleMapping } from '@saguri/registry';

interface ComposerAutoload {
  'psr-4'?: Record<string, string | string[]>;
  'psr-0'?: Record<string, string | string[]>;
}

interface ComposerJson {
  autoload?: ComposerAutoload;
  'autoload-dev'?: ComposerAutoload;
}

/** Directories that are never this repository's own configuration. */
const SKIP = /(^|\/)(vendor|node_modules|dist|build|\.git)(\/|$)/;

export async function composerModuleMap(root: string): Promise<ModuleMapping[]> {
  const out: ModuleMapping[] = [];

  const pattern = '**/composer.json';
  const paths: string[] = [];
  for await (const path of glob(pattern, { cwd: root })) {
    if (!SKIP.test(path)) paths.push(path);
  }

  for (const relative of paths.sort()) {
    // Everything an autoload map says is relative to the config's own directory.
    const base = relative.includes('/') ? `${relative.slice(0, relative.lastIndexOf('/'))}/` : '';

    let parsed: ComposerJson;
    try {
      parsed = JSON.parse(await readFile(`${root}/${relative}`, 'utf8')) as ComposerJson;
    } catch {
      // A composer.json that does not parse is the repository's problem, not a
      // reason to fail the index.
      continue;
    }

    for (const block of [parsed.autoload, parsed['autoload-dev']]) {
      for (const scheme of ['psr-4', 'psr-0'] as const) {
        for (const [prefix, target] of Object.entries(block?.[scheme] ?? {})) {
          // An empty prefix maps every namespace into a directory, which tells
          // the resolver nothing it can act on.
          if (!prefix) continue;
          for (const directory of Array.isArray(target) ? target : [target]) {
            out.push({ prefix, directory: `${base}${normalise(directory)}`, sourceRoot: base });
          }
        }
      }
    }
  }

  return out;
}

/** `./src/` and `src` both mean the same directory. */
function normalise(directory: string): string {
  const trimmed = directory.replace(/^\.\//, '').replace(/\/+$/, '');
  return trimmed === '' ? '' : `${trimmed}/`;
}
