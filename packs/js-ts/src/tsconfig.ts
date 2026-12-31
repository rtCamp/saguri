import { glob, readdir, readFile } from 'node:fs/promises';
/**
 * Path aliases, from the repository's own tsconfig.json or jsconfig.json.
 *
 * `import { thing } from '@/lib/util'` is first-party code in most modern
 * TypeScript repositories, and without the alias map its leading segment matches
 * no directory in the index -- so it reads as a dependency, the reference is
 * taken off the ladder, and a real first-party edge is lost. The repository has
 * already written down what `@/` means; this reads it.
 *
 * Comments are legal in tsconfig.json and trailing commas are common, so the
 * file is stripped before parsing rather than handed to JSON.parse as found.
 * `extends` is not followed: a base config outside the repository is not
 * something the index can see anyway.
 */
import { posix } from 'node:path';
import type { ModuleMapping } from '@saguri/registry';

interface TsConfig {
  compilerOptions?: {
    baseUrl?: string;
    paths?: Record<string, string[]>;
  };
}

const CANDIDATES = ['tsconfig.json', 'jsconfig.json'] as const;

/** Directories that are never this repository's own configuration. */
const SKIP = /(^|\/)(node_modules|vendor|dist|build|\.saguri|graphify-out|\.git|\.next|coverage)(\/|$)/;

/**
 * Every config in the tree, not only the one at the root.
 *
 * A monorepo declares its aliases per package: mem0's
 * `examples/multimodal-demo/tsconfig.json` maps `@/*` to its own `src/`, and
 * reading only the root config left `import { cn } from '@/libs/utils'`
 * classified as a dependency with the declaration sitting two directories away.
 *
 * A prefix can mean different directories in different subtrees, and all of them
 * are collected. That is sound for the question this answers -- whether a
 * specifier is first-party -- and would not be for picking which file it names,
 * which nothing here does yet.
 */
async function configPaths(root: string, names: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const name of names) {
    const pattern = `**/${name}`;
    // Dot-directories are walked, because the indexer walks them: a config in
    // one governs files that are in the index.
    for await (const path of glob(pattern, { cwd: root, exclude: (path) => SKIP.test(path) })) {
      if (SKIP.test(path)) continue;
      found.push(path);
    }
  }
  return found.sort();
}

export async function tsconfigModuleMap(root: string): Promise<ModuleMapping[]> {
  const out: ModuleMapping[] = [];

  for (const relative of await configPaths(root, CANDIDATES)) {
    const directory = relative.includes('/') ? `${relative.slice(0, relative.lastIndexOf('/'))}/` : '';

    let parsed: TsConfig;
    try {
      parsed = JSON.parse(stripJsonComments(await readFile(`${root}/${relative}`, 'utf8'))) as TsConfig;
    } catch {
      continue;
    }

    // Everything a config says is relative to the config's own directory.
    const base = `${directory}${normaliseDirectory(parsed.compilerOptions?.baseUrl ?? '')}`;
    for (const [pattern, targets] of Object.entries(parsed.compilerOptions?.paths ?? {})) {
      // Only the `prefix/*` shape maps a whole subtree; an exact-path alias
      // names one module and tells the resolver nothing about a prefix.
      if (!pattern.endsWith('*')) continue;
      const prefix = pattern.slice(0, -1);
      if (!prefix) continue;
      for (const target of targets) {
        if (!target.endsWith('*')) continue;
        out.push({
          prefix,
          directory: `${base}${normaliseDirectory(target.slice(0, -1))}`,
          sourceRoot: directory,
        });
      }
    }
    // `baseUrl` lets `src/util` name a folder with no alias written for it.
    if (parsed.compilerOptions?.baseUrl === undefined) continue;
    for (const entry of await readdir(`${root}/${base}`, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && !SKIP.test(entry.name))
        out.push({ prefix: `${entry.name}/`, directory: `${base}${entry.name}/`, sourceRoot: directory });
    }
  }

  return out;
}

export const VITE_CONFIG = 'vite.config.{js,ts,mjs,mts}';

/** `'@': path.resolve(__dirname, 'src')` and the other usual ways a Vite config writes an alias to a folder. */
const VITE_ALIAS = new RegExp(
  [
    String.raw`(['"])(?<name>[^'"\n]+)\1\s*(?::|,\s*replacement\s*:)\s*(?:`,
    String.raw`(?:path\.)?(?:resolve|join)\(\s*(?:__dirname|import\.meta\.dirname)\s*,\s*(['"])(?<resolved>[^'"\n]+)\3\s*,?\s*\)`,
    String.raw`|fileURLToPath\(\s*new URL\(\s*(['"])(?<url>[^'"\n]+)\5\s*,\s*import\.meta\.url\s*\)\s*\)`,
    '|`\\$\\{__dirname\\}/(?<template>[^`$\\n]+)`)',
  ].join(''),
  'g',
);

/**
 * Path aliases a Vite config declares. Many Vue apps write `@` only there, with
 * no tsconfig beside it. The config is code, so it is read as text and an alias
 * built any other way is left out.
 */
export async function viteModuleMap(root: string): Promise<ModuleMapping[]> {
  const out: ModuleMapping[] = [];
  for (const relative of await configPaths(root, [VITE_CONFIG])) {
    const sourceRoot = relative.slice(0, relative.lastIndexOf('/') + 1);
    for (const { groups } of (await readFile(`${root}/${relative}`, 'utf8')).matchAll(VITE_ALIAS)) {
      const { name, resolved, url, template } = groups!;
      const directory = posix.join(sourceRoot, (resolved ?? url ?? template)!, '/');
      if (directory.startsWith('../')) continue;
      out.push({
        prefix: name!.endsWith('/') ? name! : `${name}/`,
        directory: directory === './' ? '' : directory,
        sourceRoot,
      });
    }
  }
  return out;
}

function normaliseDirectory(directory: string): string {
  const trimmed = directory.replace(/^\.\//, '').replace(/\/+$/, '');
  return trimmed === '' || trimmed === '.' ? '' : `${trimmed}/`;
}

/** Enough of JSON5 for a real tsconfig: line and block comments, and trailing
 *  commas. Strings are tracked so a `//` inside one survives. */
function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  let inLine = false;
  let inBlock = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const next = text[i + 1];

    if (inLine) {
      if (c === '\n') {
        inLine = false;
        out += c;
      }
      continue;
    }
    if (inBlock) {
      if (c === '*' && next === '/') {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === '\\\\') {
        out += next ?? '';
        i++;
        continue;
      }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === '/' && next === '/') {
      inLine = true;
      i++;
      continue;
    }
    if (c === '/' && next === '*') {
      inBlock = true;
      i++;
      continue;
    }
    out += c;
  }

  return out.replace(/,(\s*[}\]])/g, '$1');
}
