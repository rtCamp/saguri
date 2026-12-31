import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type GraphDb } from '@saguri/core';

/**
 * Resolve a dotted Python path to a symbol.
 *
 * `frappe.desk.notifications.clear_doctype_notifications` means the function
 * `clear_doctype_notifications` in `frappe/desk/notifications.py`. Matching the
 * module path is what makes this precise rather than a bare-name guess.
 */
export class DottedPathResolver {
  readonly #byPathAndName: Map<string, string>;
  readonly #byName: Map<string, string[]>;
  /** Package names this repository holds, so a path into any other app is known to be elsewhere. */
  readonly #packages = new Set<string>();

  constructor(db: GraphDb) {
    this.#byPathAndName = new Map();
    this.#byName = new Map();

    const rows = db.db
      .query<{ id: string; name: string; path: string; qname: string }, []>(
        `SELECT s.id, s.name, s.qname, f.path
           FROM symbols s JOIN files f ON f.id = s.file_id
          WHERE s.lang = 'python' AND s.kind IN ('function','method','class')`,
      )
      .all();

    for (const row of rows) {
      const module = row.path
        .replace(/\.py$/, '')
        .replace(/\/__init__$/, '')
        .replaceAll('/', '.');
      this.#packages.add(module.split('.')[0]!);
      this.#byPathAndName.set(`${module}.${row.qname}`, row.id);
      this.#byPathAndName.set(`${module}.${row.name}`, row.id);
      const list = this.#byName.get(row.name);
      if (list) list.push(row.id);
      else this.#byName.set(row.name, [row.id]);
    }
    for (const { path } of db.db
      .query<{ path: string }, []>("SELECT path FROM files WHERE path LIKE '%/hooks.py' OR path = 'hooks.py'")
      .all()) {
      // At the root, the repository is the app itself and only `app_name` says what it is called.
      const app =
        path.split('/').at(-2) ??
        /^app_name\s*=\s*['"](\w+)/m.exec(readFileSync(join(db.info.root, path), 'utf8'))?.[1];
      if (app) this.#packages.add(app);
    }
  }

  resolve(dotted: string): { id: string; confidence: number } | null {
    const exact = this.#byPathAndName.get(dotted);
    if (exact) return { id: exact, confidence: 1.0 };

    // `frappe.client.get` is not whichever local function is called `get`.
    if (dotted.includes('.') && !this.#packages.has(dotted.split('.')[0]!)) return null;

    const matches = new Set<string>();
    for (const [key, id] of this.#byPathAndName)
      if (key.endsWith(`.${dotted}`) || dotted.endsWith(`.${key}`)) matches.add(id);
    if (matches.size === 1) return { id: [...matches][0]!, confidence: 0.8 };
    if (matches.size > 1) return { id: [...matches].sort()[0]!, confidence: 0.25 };

    const name = dotted.split('.').pop()!;
    const candidates = this.#byName.get(name);
    if (candidates?.length === 1) return { id: candidates[0]!, confidence: 0.6 };
    if (candidates && candidates.length > 1) return { id: candidates[0]!, confidence: 0.25 };
    return null;
  }

  /** The controller class beside a DocType schema, by directory convention. */
  controllerFor(schemaPath: string, doctypeName: string): string | null {
    const module = schemaPath.replace(/\.json$/, '').replaceAll('/', '.');
    const klass = doctypeName.replaceAll(' ', '');
    return this.#byPathAndName.get(`${module}.${klass}`) ?? null;
  }
}
