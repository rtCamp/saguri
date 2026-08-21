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

export async function tsconfigModuleMap(root: string): Promise<ModuleMapping[]> {
  const out: ModuleMapping[] = [];

  for (const name of CANDIDATES) {
    const file = Bun.file(`${root}/${name}`);
    if (!(await file.exists())) continue;

    let parsed: TsConfig;
    try {
      parsed = JSON.parse(stripJsonComments(await file.text())) as TsConfig;
    } catch {
      continue;
    }

    const base = normaliseDirectory(parsed.compilerOptions?.baseUrl ?? '');
    for (const [pattern, targets] of Object.entries(parsed.compilerOptions?.paths ?? {})) {
      // Only the `prefix/*` shape maps a whole subtree; an exact-path alias
      // names one module and tells the resolver nothing about a prefix.
      if (!pattern.endsWith('*')) continue;
      const prefix = pattern.slice(0, -1);
      if (!prefix) continue;
      for (const target of targets) {
        if (!target.endsWith('*')) continue;
        out.push({ prefix, directory: `${base}${normaliseDirectory(target.slice(0, -1))}` });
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
