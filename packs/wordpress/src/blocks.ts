import { posix } from 'node:path';
import type { Literal } from '../../support/src/facts.ts';

/** Each indexed block.json, by its folder, with the block it names. */
export function blockFolders(raw: { prepare(sql: string): any }): Map<string, string> {
  const rows = raw.prepare(`SELECT name, json_extract(meta, '$.path') AS path FROM entities WHERE framework = 'wordpress' AND kind = 'block' AND json_extract(meta, '$.path') LIKE '%block.json' ORDER BY path`).all() as { name: string; path: string }[];
  return new Map(rows.map((row) => [posix.dirname(row.path), row.name]));
}

/**
 * The block `register_block_type( __DIR__ . '/build/hero' )` registers: the
 * one whose block.json is in that folder, or in the `src` folder it is built
 * from. After a constant or variable, the only folder that ends that way.
 */
export function blockAt(arg: Literal | undefined, path: string, folders: Map<string, string>): string | null {
  const [base, ...rest] = Array.isArray(arg?.concat) ? arg.concat : arg?.kind === 'const' ? [arg] : [];
  if (!base || rest.some((part) => part.kind !== 'string')) return null;
  const written = String(base.raw ?? base.value ?? '');
  const tail = rest.map((part) => part.value).join('').replace(/\/?(?:block\.json)?$/, '');
  const here = /^(?:__DIR__|(?:dirname|plugin_dir_path)\(\s*__FILE__\s*\))$/.test(written);
  if (!here && !tail) return null;
  for (const folder of [tail, tail.replace(/(^|\/)build(?=\/|$)/, '$1src')]) {
    if (here) { const found = folders.get(posix.join(posix.dirname(path), folder)); if (found) return found; continue; }
    const ending = [...folders].filter(([known]) => `/${known}`.endsWith(`/${folder.replace(/^\/+/, '')}`));
    if (ending.length === 1) return ending[0]![1];
  }
  return null;
}
