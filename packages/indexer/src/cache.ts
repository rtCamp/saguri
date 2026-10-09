import { readFileSync, writeFileSync, mkdirSync, renameSync, globSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileContentHash } from '@saguri/core';
import type { ParseOutcome } from '@saguri/parse';

export function versionStamp(languages: readonly { id: string; grammarPath: string; extract: unknown }[]): string {
  const base = fileURLToPath(new URL('../../../', import.meta.url));
  const code = ['packages/parse/src/**/*.ts', 'packs/*/src/**/*.ts', 'packages/parse/src/**/*.js', 'packs/*/src/**/*.js', 'packs/*/src/*.json'].flatMap((pattern) => globSync(pattern, { cwd: base })).filter((path) => !path.endsWith('.test.ts')).sort();
  const parts = code.map((path) => `${path}:${fileContentHash(readFileSync(join(base, path), 'utf8'))}`);
  parts.push('web-tree-sitter:0.24.7', 'secret-rules:1');
  for (const language of languages) parts.push(`${language.id}:${fileContentHash(readFileSync(language.grammarPath).toString('base64'))}:${fileContentHash(String(language.extract))}`);
  return fileContentHash(parts.join('|'));
}
export class ParseCache {
  readonly directory: string;
  constructor(root: string) { this.directory = join(process.env.SAGURI_CACHE_DIR ?? join(root, '.saguri'), 'parse-cache'); mkdirSync(this.directory, { recursive: true }); }
  path(key: string): string { return join(this.directory, `${fileContentHash(key)}.json`); }
  get(key: string): ParseOutcome | null {
    try { return JSON.parse(readFileSync(this.path(key), 'utf8')) as ParseOutcome; } catch { return null; }
  }
  set(key: string, outcome: ParseOutcome): void {
    const path = this.path(key); const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({...outcome,ms:0}), { mode: 0o600 }); renameSync(temporary, path);
  }
}
