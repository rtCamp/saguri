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
 * Only the root composer.json and any in a workspace-shaped subdirectory are
 * read; `vendor/` is not walked, because a dependency's own autoload map does
 * not make its namespaces first-party to this repository.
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

export async function composerModuleMap(root: string): Promise<ModuleMapping[]> {
  const file = Bun.file(`${root}/composer.json`);
  if (!(await file.exists())) return [];

  let parsed: ComposerJson;
  try {
    parsed = (await file.json()) as ComposerJson;
  } catch {
    // A composer.json that does not parse is the repository's problem, not a
    // reason to fail the index.
    return [];
  }

  const out: ModuleMapping[] = [];
  for (const block of [parsed.autoload, parsed['autoload-dev']]) {
    for (const scheme of ['psr-4', 'psr-0'] as const) {
      for (const [prefix, target] of Object.entries(block?.[scheme] ?? {})) {
        // An empty prefix maps every namespace into a directory, which tells the
        // resolver nothing it can act on.
        if (!prefix) continue;
        for (const directory of Array.isArray(target) ? target : [target]) {
          out.push({ prefix, directory: normalise(directory) });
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
