import { readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import type { Facts } from '../../support/src/facts.ts';

const BLOCK_FILES = [
  'render',
  'editorScript',
  'script',
  'viewScript',
  'viewScriptModule',
  'style',
  'viewStyle',
];

/** Links built files to the source they come from: `build/index.js` to `src/index.tsx`. */
export function runAssetAliases(facts: Facts, root: string): void {
  const files = new Set(facts.files('*').map((file) => file.path));
  for (const file of facts.files('*.asset.php')) {
    const output = file.path.replace(/\.asset\.php$/, '.js');
    const source = sourceFor(output, files);
    if (!source) {
      facts.notes.push(`${file.path}: source alias unresolved`);
      continue;
    }
    const text = readFileSync(join(root, file.path), 'utf8');
    const dependencies = text.match(/['"]dependencies['"]\s*=>\s*(?:array\s*\(|\[)([\s\S]*?)(?:\)|\])/i)?.[1];
    const handles = [...(dependencies ?? '').matchAll(/['"](wp-[\w-]+)['"]/g)].map((match) => match[1]!);
    alias(facts, output, source, { asset: file.path, dependencies: handles, convention: 'wp-scripts' });
    alias(facts, file.path, source, { output });
  }
  for (const file of facts.files('*block.json')) {
    let data: any;
    try {
      data = JSON.parse(readFileSync(join(root, file.path), 'utf8'));
    } catch {
      continue;
    }
    const block = facts.entity('block', String(data.name ?? file.path), null, { ...data, path: file.path });
    for (const key of BLOCK_FILES)
      for (const value of [data[key]].flat())
        if (typeof value === 'string' && value.startsWith('file:'))
          linkBlockFile(facts, files, { path: file.path, block, name: data.name }, key, value);
  }
}

function sourceFor(output: string, files: ReadonlySet<string>): string | null {
  const source = output.replace(/(^|\/)build\//, '$1src/');
  if (source === output) return null;
  const stem = source.replace(/\.(?:js|css|php)$/, '');
  return (
    [source, `${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.scss`, `${stem}.css`, `${stem}.php`].find(
      (path) => files.has(path),
    ) ?? null
  );
}

function alias(facts: Facts, output: string, source: string, meta: unknown): void {
  facts.db.db.run(
    'INSERT INTO aliases VALUES(?,?,?,?) ON CONFLICT(alias,kind) DO UPDATE SET target=excluded.target,meta=excluded.meta',
    [output, source, 'wordpress:build', JSON.stringify(meta)],
  );
}

/** `"viewScript": "file:./view.js"` in a block.json: the source of that file, and the template a `render` file is. */
function linkBlockFile(
  facts: Facts,
  files: ReadonlySet<string>,
  manifest: { path: string; block: string; name: unknown },
  key: string,
  value: string,
): void {
  const { path, block, name } = manifest;
  const output = posix.normalize(posix.join(dirname(path), value.slice(5)));
  const source = sourceFor(output, files) ?? (files.has(output) ? output : null);
  if (!source) {
    facts.notes.push(`${path}: ${value} source unresolved`);
    return;
  }
  alias(facts, output, source, { block: name, field: key });
  const template =
    key === 'render'
      ? (facts.db.db
          .prepare(
            "SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.path=? AND s.kind='file'",
          )
          .get(source) as { id: string } | undefined)
      : undefined;
  if (template) {
    facts.edge(block, template.id, 'dispatches', 1, { role: 'render' });
    facts.entry(template.id, 'block_render');
  }
  facts.db.db.run('UPDATE entities SET meta=json_set(meta,?,?) WHERE id=?', [
    `$.source_${key}`,
    source,
    block,
  ]);
}
