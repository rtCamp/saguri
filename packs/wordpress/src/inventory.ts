import { basename, dirname } from 'node:path';
import { entityId, type GraphDb, scanSecrets } from '@saguri/core';
import { readInventoryHeader, type SkippedFile } from '@saguri/indexer';

const HEADER_FIELDS = [
  'Plugin Name',
  'Theme Name',
  'Version',
  'Author',
  'Author URI',
  'Plugin URI',
  'Theme URI',
  'Update URI',
  'Text Domain',
];

interface InstalledFile {
  /** Null for a file the index skipped, which can still carry a plugin header. */
  id: number | null;
  path: string;
  provenance: string;
}
/** A plugin or theme, as its header file describes it. */
interface Unit {
  kind: 'theme' | 'plugin';
  path: string;
  header: string;
  name: string;
  fields: Record<string, string>;
  provenance: string;
  headers: string[];
}

/** Installed units are keyed by path, so equal display names never collapse. */
export function runWordPressInventory(
  db: GraphDb,
  root: string,
): { entities: number; edges: number; notes: string[] } {
  const notes: string[] = [];
  const indexed = db.db
    .prepare('SELECT id,path,provenance FROM files ORDER BY path')
    .all() as unknown as InstalledFile[];
  const skipped = JSON.parse(db.getMeta('skipped_files') ?? '[]') as SkippedFile[];
  const files: InstalledFile[] = [...indexed, ...skipped.map((file) => ({ ...file, id: null }))].sort(
    (a, b) => a.path.localeCompare(b.path),
  );
  const units = findUnits(files, root, notes);
  let edges = 0;
  for (const unit of units) {
    const members = files.filter((file) =>
      unit.path === '.' ? true : file.path === unit.path || file.path.startsWith(unit.path + '/'),
    );
    if (unit.headers.length > 1)
      notes.push(
        `${unit.path}: multiple ${unit.kind} headers; selected ${unit.header}; candidates: ${unit.headers.join(', ')}`,
      );
    edges += linkMembers(db, unit, storeUnit(db, unit, members.length), members);
  }
  return { entities: units.length, edges, notes };
}

function findUnits(files: readonly InstalledFile[], root: string, notes: string[]): Unit[] {
  const units = new Map<string, Unit>();
  for (const file of files) {
    const kind = headerKind(file.path);
    if (!kind) continue;
    let source: string;
    try {
      source = readInventoryHeader(root, file.path);
    } catch (error) {
      notes.push(`${file.path}: ${(error as Error).message}`);
      continue;
    }
    const fields = headerFields(source);
    const name = fields[kind === 'theme' ? 'Theme Name' : 'Plugin Name'];
    if (!name) continue;
    // A single-file mu-plugin owns itself rather than every sibling plugin.
    const path = /(?:^|\/)(?:plugins|mu-plugins)\/[^/]+\.php$/.test(file.path)
      ? file.path
      : dirname(file.path);
    const chosen = { header: file.path, name, fields, provenance: file.provenance };
    const previous = units.get(`${kind}:${path}`);
    if (!previous) units.set(`${kind}:${path}`, { kind, path, ...chosen, headers: [file.path] });
    else {
      previous.headers.push(file.path);
      if (basename(file.path) === basename(path) + '.php') Object.assign(previous, chosen);
    }
  }
  return [...units.values()];
}

/** Whether WordPress would read this file for a theme or plugin header. */
function headerKind(path: string): Unit['kind'] | null {
  if (path === 'style.css' || /(?:^|\/)themes\/[^/]+\/style\.css$/.test(path)) return 'theme';
  if (!path.endsWith('.php')) return null;
  const inPlugins = /(?:^|\/)(?:plugins|mu-plugins)\/(?:[^/]+\/)?[^/]+\.php$/.test(path);
  return inPlugins || !path.includes('/') ? 'plugin' : null;
}

function headerFields(source: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const label of HEADER_FIELDS) {
    const value = source
      .match(new RegExp(`^[ \\t/*#@]*${label}:[ \\t]*(.*)$`, 'mi'))?.[1]
      ?.replace(/\s*(?:\*\/|\?>).*$/, '')
      .trim();
    if (value) fields[label] = scanSecrets(value).source;
  }
  return fields;
}

function slugOf(unit: Unit): string {
  if (unit.path !== '.') return basename(unit.path).replace(/\.php$/, '');
  if (unit.fields['Text Domain']) return unit.fields['Text Domain'];
  if (unit.kind === 'plugin') return basename(unit.header, '.php');
  const slug = unit.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'theme';
}

function storeUnit(db: GraphDb, unit: Unit, fileCount: number): string {
  const id = entityId('wordpress', unit.kind, unit.path);
  const about = {
    slug: slugOf(unit),
    version: unit.fields.Version ?? null,
    author: unit.fields.Author ?? null,
    author_uri: unit.fields['Author URI'] ?? null,
    update_uri: unit.fields['Update URI'] ?? null,
  };
  const publicMeta = {
    ...about,
    unit_id: id,
    unit_path: unit.path,
    header_path: unit.header,
    provenance: unit.provenance,
    ...(unit.headers.length > 1 ? { header_candidates: unit.headers } : {}),
  };
  const meta = {
    name: unit.name,
    ...about,
    path: unit.path,
    header_path: unit.header,
    unit_id: id,
    unit_path: unit.path,
    provenance: unit.provenance,
    line: 1,
    file_count: fileCount,
    public_meta: publicMeta,
  };
  const owner = db.db
    .prepare(
      "SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.path=? AND s.kind='file' LIMIT 1",
    )
    .get(unit.header) as { id: string } | undefined;
  db.db.run(
    'INSERT INTO entities(id,framework,kind,name,defined_by,meta) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,defined_by=excluded.defined_by,meta=excluded.meta',
    [id, 'wordpress', unit.kind, unit.name, owner?.id ?? null, JSON.stringify(meta)],
  );
  return id;
}

/** File symbols make membership available without a framework-specific schema. */
function linkMembers(db: GraphDb, unit: Unit, id: string, members: readonly InstalledFile[]): number {
  let edges = 0;
  const fileSymbols = db.db.prepare("SELECT id FROM symbols WHERE file_id=? AND kind='file'");
  for (const file of members) {
    if (file.id === null) continue;
    const meta = JSON.stringify({ path: file.path, unit_path: unit.path, provenance: file.provenance });
    for (const symbol of fileSymbols.all(file.id) as { id: string }[]) {
      db.db.run('INSERT OR REPLACE INTO edges(src,dst,type,confidence,weight,meta) VALUES(?,?,?,1,1,?)', [
        symbol.id,
        id,
        'wordpress:belongs_to',
        meta,
      ]);
      edges++;
    }
  }
  return edges;
}
