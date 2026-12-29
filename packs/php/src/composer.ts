import { glob, readFile } from 'node:fs/promises';
import { relative as relativePath, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileParser } from '@saguri/parse';
/**
 * PSR-4 autoload prefixes, from the repository's own composer.json.
 *
 * This answers a narrow question: whether a namespace prefix names first-party
 * code. `use App\Models\User` in a repository whose composer.json maps `App\`
 * to `src/` is not a call into a dependency, however unlike a directory the
 * prefix looks -- and every rung below the import test matches on a bare name,
 * so getting that wrong is expensive.
 *
 * Every composer.json in the tree is read, because a monorepo declares its
 * autoload map per package. `vendor/` is not walked: a dependency's own autoload
 * map does not make its namespaces first-party to this repository.
 */
import type { ModuleMapping } from '@saguri/registry';

interface ComposerAutoload {
  'psr-4'?: Record<string, string | string[]>;
  'psr-0'?: Record<string, string | string[]>;
  classmap?: string[];
}

interface ComposerJson {
  autoload?: ComposerAutoload;
  'autoload-dev'?: ComposerAutoload;
}

/** The PHP files a classmap entry covers: one file, or every file in a directory. */
async function classmapFiles(root: string, base: string, target: string): Promise<string[]> {
  const location = resolve(root, base, target);
  if (relativePath(root, location).startsWith('..')) return [];
  const pattern = relativePath(root, location).replaceAll('\\', '/');
  const matches = new Set<string>();
  for (const candidate of [pattern, `${pattern}/**/*.php`])
    for await (const path of glob(candidate, { cwd: root })) if (/\.php$/i.test(path)) matches.add(path);
  return [...matches].sort();
}

async function createParser(): Promise<FileParser> {
  const { extractPhp } = await import('./extract.ts');
  return FileParser.create([
    {
      id: 'php',
      grammarPath: fileURLToPath(new URL('../../../grammars/tree-sitter-php.wasm', import.meta.url)),
      nativeGrammar: { bindingRoot: '../..', module: 'tree-sitter-php', export: 'php' },
      extract: extractPhp,
    },
  ]);
}

/** Directories that are never this repository's own configuration. */
const SKIP = /(^|\/)(vendor|node_modules|dist|build|\.saguri|graphify-out|\.git)(\/|$)/;

export async function composerModuleMap(root: string): Promise<ModuleMapping[]> {
  const out: ModuleMapping[] = [];
  let parser: FileParser | undefined;

  const pattern = '**/composer.json';
  const paths: string[] = [];
  for await (const path of glob(pattern, { cwd: root, exclude: (path) => SKIP.test(path) })) {
    if (!SKIP.test(path)) paths.push(path);
  }

  try {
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
        for (const target of block?.classmap ?? []) {
          if (typeof target !== 'string') continue;
          const files = await classmapFiles(root, base, target);
          if (files.length) parser ??= await createParser();
          for (const path of files) {
            const outcome = parser!.parse({
              path,
              languageId: 'php',
              source: await readFile(join(root, path), 'utf8'),
            });
            for (const symbol of outcome.result.symbols)
              if (['class', 'interface', 'trait', 'enum'].includes(symbol.kind))
                out.push({ prefix: symbol.qname, directory: path, sourceRoot: base });
          }
        }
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
  } finally {
    parser?.close();
  }
}

/** `./src/` and `src` both mean the same directory. */
function normalise(directory: string): string {
  const trimmed = directory.replace(/^\.\//, '').replace(/\/+$/, '');
  return trimmed === '' ? '' : `${trimmed}/`;
}
