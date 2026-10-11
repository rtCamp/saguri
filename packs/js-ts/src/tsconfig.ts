import { glob, readFile } from 'node:fs/promises';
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
async function configPaths(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of CANDIDATES) {
    const pattern = `**/${name}`;
    // Dot-directories are walked, because the indexer walks them: a config in
    // one governs files that are in the index.
    for await (const path of glob(pattern, { cwd: root, exclude:(path)=>SKIP.test(path) })) {
      if (SKIP.test(path)) continue;
      found.push(path);
    }
  }
  return found.sort();
}

export async function tsconfigModuleMap(root: string): Promise<ModuleMapping[]> {
  const out: ModuleMapping[] = [];

  for (const relative of await configPaths(root)) {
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
      if (c === '\n') { inLine = false; out += c; }
      continue;
    }
    if (inBlock) {
      if (c === '*' && next === '/') { inBlock = false; i++; }
      continue;
    }
    if (inString) {
      out += c;
      if (c === '\\\\') { out += next ?? ''; i++; continue; }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; out += c; continue; }
    if (c === '/' && next === '/') { inLine = true; i++; continue; }
    if (c === '/' && next === '*') { inBlock = true; i++; continue; }
    out += c;
  }

  return out.replace(/,(\s*[}\]])/g, '$1');
}
