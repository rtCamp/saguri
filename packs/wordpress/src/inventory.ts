import { basename, dirname } from 'node:path';
import { entityId, type GraphDb } from '@saguri/core';
import { readInventoryHeader, type SkippedFile } from '@saguri/indexer';
import { scanSecrets } from '../../../packages/indexer/src/secrets.ts';

/** Installed units are keyed by path, so equal display names never collapse. */
export function runWordPressInventory(
  db: GraphDb,
  root: string,
): { entities: number; edges: number; notes: string[] } {
  const result = { entities: 0, edges: 0, notes: [] as string[] };
  const indexed = db.db.prepare('SELECT id,path,provenance FROM files ORDER BY path').all() as {
    id: number;
    path: string;
    provenance: string;
  }[];
  const skipped = JSON.parse(db.getMeta('skipped_files') ?? '[]') as SkippedFile[];
  const files: { id: number | null; path: string; provenance: string }[] = [
    ...indexed,
    ...skipped.map((file) => ({ ...file, id: null })),
  ].sort((a, b) => a.path.localeCompare(b.path));
  const units = new Map<
    string,
    {
      kind: string;
      path: string;
      header: string;
      name: string;
      fields: Record<string, string>;
      provenance: string;
      headers: string[];
    }
  >();
  for (const file of files) {
    const theme =
      basename(file.path) === 'style.css' &&
      (/(?:^|\/)themes\/[^/]+\/style\.css$/.test(file.path) || file.path === 'style.css');
    const plugin =
      file.path.endsWith('.php') &&
      (/(?:^|\/)(?:plugins|mu-plugins)\/(?:[^/]+\/)?[^/]+\.php$/.test(file.path) || !file.path.includes('/'));
    if (!theme && !plugin) continue;
    let source: string;
    try {
      source = readInventoryHeader(root, file.path);
    } catch (error) {
      result.notes.push(`${file.path}: ${(error as Error).message}`);
      continue;
    }
    const fields: Record<string, string> = {};
    for (const label of [
      'Plugin Name',
      'Theme Name',
      'Version',
      'Author',
      'Author URI',
      'Plugin URI',
      'Theme URI',
      'Update URI',
      'Text Domain',
    ]) {
      const value = source
        .match(new RegExp(`^[ \\t/*#@]*${label}:[ \\t]*(.*)$`, 'mi'))?.[1]
        ?.replace(/\s*(?:\*\/|\?>).*$/, '')
        .trim();
      if (value) fields[label] = scanSecrets(value).source;
    }
    const kind = theme ? 'theme' : 'plugin';
    const name = fields[theme ? 'Theme Name' : 'Plugin Name'];
    if (!name) continue;
    // A single-file mu-plugin owns itself rather than every sibling plugin.
    const unitPath = /(?:^|\/)(?:plugins|mu-plugins)\/[^/]+\.php$/.test(file.path)
      ? file.path
      : dirname(file.path);
    const key = `${kind}:${unitPath}`;
    const previous = units.get(key);
    if (!previous)
      units.set(key, {
        kind,
        path: unitPath,
        header: file.path,
        name,
        fields,
        provenance: file.provenance,
        headers: [file.path],
      });
    else {
      previous.headers.push(file.path);
      if (basename(file.path) === basename(unitPath) + '.php')
        Object.assign(previous, { header: file.path, name, fields, provenance: file.provenance });
    }
  }
  for (const unit of units.values()) {
    const id = entityId('wordpress', unit.kind, unit.path);
    const members = files.filter((file) =>
      unit.path === '.' ? true : file.path === unit.path || file.path.startsWith(unit.path + '/'),
    );
    const meta = {
      name: unit.name,
      slug:
        unit.path === '.'
          ? (unit.fields['Text Domain'] ??
            (unit.kind === 'plugin'
              ? basename(unit.header, '.php')
              : unit.name
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, '-')
                  .replace(/^-|-$/g, '') || 'theme'))
          : basename(unit.path).replace(/\.php$/, ''),
      version: unit.fields.Version ?? null,
      author: unit.fields.Author ?? null,
      author_uri: unit.fields['Author URI'] ?? null,
      update_uri: unit.fields['Update URI'] ?? null,
      path: unit.path,
      header_path: unit.header,
      unit_id: id,
      unit_path: unit.path,
      provenance: unit.provenance,
      line: 1,
      file_count: members.length,
    };
    if (unit.headers.length > 1)
      result.notes.push(
        `${unit.path}: multiple ${unit.kind} headers; selected ${unit.header}; candidates: ${unit.headers.join(', ')}`,
      );
    const publicMeta = {
      slug: meta.slug,
      version: meta.version,
      author: meta.author,
      author_uri: meta.author_uri,
      update_uri: meta.update_uri,
      unit_id: id,
      unit_path: unit.path,
      header_path: unit.header,
      provenance: unit.provenance,
      ...(unit.headers.length > 1 ? { header_candidates: unit.headers } : {}),
    };
    const owner = db.db
      .prepare(
        "SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.path=? AND s.kind='file' LIMIT 1",
      )
      .get(unit.header) as { id: string } | undefined;
    db.db.run(
      'INSERT INTO entities(id,framework,kind,name,defined_by,meta) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,defined_by=excluded.defined_by,meta=excluded.meta',
      [
        id,
        'wordpress',
        unit.kind,
        unit.name,
        owner?.id ?? null,
        JSON.stringify({ ...meta, public_meta: publicMeta }),
      ],
    );
    result.entities++;
    // File symbols make membership available without a framework-specific schema.
    for (const file of members.filter((file) => file.id !== null))
      for (const symbol of db.db
        .prepare("SELECT id FROM symbols WHERE file_id=? AND kind='file'")
        .all(file.id) as { id: string }[]) {
        db.db.run('INSERT OR REPLACE INTO edges(src,dst,type,confidence,weight,meta) VALUES(?,?,?,1,1,?)', [
          symbol.id,
          id,
          'wordpress:belongs_to',
          JSON.stringify({ path: file.path, unit_path: unit.path, provenance: file.provenance }),
        ]);
        result.edges++;
      }
  }
  return result;
}
