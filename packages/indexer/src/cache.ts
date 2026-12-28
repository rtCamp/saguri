import { readFileSync, writeFileSync, mkdirSync, renameSync, globSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileContentHash, stateDirectory } from '@saguri/core';
import type { ParseOutcome } from '@saguri/parse';
import type { NativeGrammar } from '@saguri/parse';

export function versionStamp(
  languages: readonly { id: string; grammarPath: string; nativeGrammar?: NativeGrammar; extract: unknown }[],
): string {
  const base = fileURLToPath(new URL('../../../', import.meta.url));
  const code = [
    'packages/parse/src/**/*.{ts,js}',
    'packages/indexer/src/**/*.{ts,js}',
    'packs/*/src/**/*.{ts,js}',
    'packs/*/src/*.json',
  ]
    .flatMap((pattern) => globSync(pattern, { cwd: base }))
    .filter((path) => !/\.test\.[tj]s$/.test(path))
    .sort();
  const parts = code.map((path) => `${path}:${fileContentHash(readFileSync(join(base, path), 'utf8'))}`);
  parts.push('web-tree-sitter:0.24.7', 'secret-rules:1');
  // Native modules are version-pinned in the lockfile. Hash those identities
  // without loading unused grammars or allocating base64 copies of WASM files.
  if (languages.some((language) => language.nativeGrammar)) {
    const lockfile = join(
      base,
      existsSync(join(base, 'dependency-lock.json')) ? 'dependency-lock.json' : 'package-lock.json',
    );
    parts.push(fileContentHash(readFileSync(lockfile)));
  }
  for (const language of languages)
    parts.push(
      `${language.id}:${language.nativeGrammar ? JSON.stringify(language.nativeGrammar) : fileContentHash(readFileSync(language.grammarPath))}:${fileContentHash(String(language.extract))}`,
    );
  return fileContentHash(parts.join('|'));
}
export class ParseCache {
  readonly directory: string;
  constructor(root: string) {
    this.directory = join(process.env.SAGURI_CACHE_DIR ?? stateDirectory(root), 'parse-cache');
    mkdirSync(this.directory, { recursive: true });
  }
  path(key: string): string {
    return join(this.directory, `${fileContentHash(key)}.json`);
  }
  get(key: string): ParseOutcome | null {
    try {
      return JSON.parse(readFileSync(this.path(key), 'utf8')) as ParseOutcome;
    } catch {
      return null;
    }
  }
  set(key: string, outcome: ParseOutcome): void {
    const path = this.path(key);
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ ...outcome, ms: 0 }), { mode: 0o600 });
    renameSync(temporary, path);
  }
}

/** Extraction stores file coordinates and file-symbol names; adapt a cached result to the path reusing it. */
export function relocate({ result }: ParseOutcome, path: string): void {
  const original = result.symbols.find((symbol) => symbol.kind === 'file')?.qname;
  for (const scope of result.scopes) {
    if (scope.kind === 'file') scope.name = path;
    else if (original && scope.name?.startsWith(original + ':'))
      scope.name = path + scope.name.slice(original.length);
  }
  for (const symbol of result.symbols) {
    if (symbol.kind === 'file') {
      symbol.name = path.split('/').pop() ?? path;
      symbol.qname = path;
    } else if (original && symbol.qname.startsWith(original + ':'))
      symbol.qname = path + symbol.qname.slice(original.length);
  }
}
