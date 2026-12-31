import { Facts } from '../../support/src/facts.ts';
import { writeClassChains, type ClassContribution } from './class-chains.ts';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { type GraphDb, entityId } from '@saguri/core';
import { FileParser, field, type Node } from '@saguri/parse';

const grammarPath = fileURLToPath(new URL('../../../grammars/tree-sitter-python.wasm', import.meta.url));

/**
 * Frappe semantics.
 *
 * Frappe's wiring lives in data, not in calls:
 *
 *   hooks.py            nested Python dicts of dotted handler paths
 *   <doctype>.json      the schema, with its module and fields
 *   <doctype>.py        the controller class, found by directory convention
 *
 * None of that is expressible as "argument N of function X is the event name".
 * It is why the pack seam carries scripted passes and a file-reader capability
 * rather than a declarative table.
 */

const FRAMEWORK = 'frappe';

/** Document lifecycle events, for classifying what a doc_event key means. */
export const LIFECYCLE_EVENTS = new Set([
  'before_insert',
  'after_insert',
  'before_validate',
  'validate',
  'on_update',
  'before_save',
  'after_save',
  'before_submit',
  'on_submit',
  'before_cancel',
  'on_cancel',
  'on_trash',
  'after_delete',
  'before_rename',
  'after_rename',
  'on_update_after_submit',
  'on_change',
  'before_print',
  'autoname',
]);

/** hooks.py keys read with their own shape. Every other key is a list, dict or string of paths. */
const SHAPED_HOOKS = new Set([
  'doc_events',
  'scheduler_events',
  'override_whitelisted_methods',
  'override_doctype_class',
]);
/** Keys Frappe itself defines: worth an entity even when no handler is in this repository. */
const KNOWN_HOOKS = new Set([
  'fixtures',
  'permission_query_conditions',
  'has_permission',
  'doctype_js',
  'app_include_js',
  'website_route_rules',
  'jinja',
  'required_apps',
  'extend_doctype_class',
  'before_install',
  'after_install',
  'before_migrate',
  'after_migrate',
]);

export interface FrappePassResult {
  entities: number;
  edges: number;
  notes: string[];
}

interface AuxFile {
  id: number;
  path: string;
}

export async function runFrappePass(db: GraphDb, root: string): Promise<FrappePassResult> {
  const raw = db.db;
  raw.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', ['frappe:fires', 'fires']);
  raw.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', ['frappe:fires', 8]);
  raw.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', ['frappe:dispatches', 'dispatches']);
  raw.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', ['frappe:dispatches', 8]);
  const result: FrappePassResult = { entities: 0, edges: 0, notes: [] };
  const contributions: ClassContribution[] = [];

  const aux = raw
    .query<AuxFile, []>(`SELECT id, path FROM files WHERE lang IS NULL AND provenance <> 'test'`)
    .all();

  const hooksFiles = aux.filter((f) => f.path.endsWith('hooks.py') || f.path.endsWith('/hooks.py'));
  const doctypeFiles = aux.filter((f) => /\/doctype\/[^/]+\/[^/]+\.json$/.test(f.path));

  // hooks.py is Python, so it is also indexed as source; read it from the
  // auxiliary list or fall back to the source list.
  const hooksFromSource = raw
    .query<AuxFile, []>(`SELECT id, path FROM files WHERE path LIKE '%hooks.py' AND provenance <> 'test'`)
    .all();
  const allHooks = dedupe([...hooksFiles, ...hooksFromSource]);

  const insertEntity = raw.prepare(
    `INSERT INTO entities (id, framework, kind, name, defined_by, meta)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET meta = excluded.meta,
       defined_by = COALESCE(excluded.defined_by, defined_by)`,
  );
  const insertEdge = raw.prepare(
    `INSERT INTO edges (src, dst, type, confidence, weight, meta)
     VALUES (?, ?, ?, ?, 1.0, ?)
     ON CONFLICT(src, dst, type) DO UPDATE SET weight = weight + 1.0,
       confidence = MAX(confidence, excluded.confidence)`,
  );

  const seen = new Set<string>();
  const addEntity = (kind: string, name: string, definedBy: string | null, meta: Record<string, unknown>) => {
    const id = entityId(FRAMEWORK, kind, name);
    if (!seen.has(id)) {
      seen.add(id);
      result.entities++;
    }
    insertEntity.run(id, FRAMEWORK, kind, name, definedBy, JSON.stringify(meta));
    return id;
  };
  const addEdge = (
    src: string,
    dst: string,
    type: string,
    confidence: number,
    meta: Record<string, unknown> = {},
  ) => {
    insertEdge.run(src, dst, type, confidence, JSON.stringify(meta));
    result.edges++;
  };

  const resolver = new DottedPathResolver(db);

  // The methods of a class and of its bases, the nearest one of each name.
  // CROSS JOIN keeps the order as written: SQLite otherwise starts from every symbol in the index.
  const lifecycle =
    raw.prepare(`WITH RECURSIVE up(id, depth) AS (SELECT ?, 0 UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type = 'extends' WHERE up.depth < 12)
    SELECT m.id, m.name, MIN(up.depth) FROM up CROSS JOIN symbols c ON c.id = up.id CROSS JOIN symbols m ON m.file_id = c.file_id AND m.kind = 'method' AND m.qname = c.qname || '.' || m.name GROUP BY m.name`);

  // ------------------------------------------------------------- doctypes
  for (const file of doctypeFiles) {
    try {
      const schema = JSON.parse(readFileSync(join(root, file.path), 'utf8')) as Record<string, unknown>;
      if (schema.doctype !== 'DocType' || typeof schema.name !== 'string') continue;

      const fields = Array.isArray(schema.fields) ? schema.fields : [];
      const controller = resolver.controllerFor(file.path, schema.name);

      const entity = addEntity('doctype', schema.name, controller, {
        module: schema.module ?? null,
        path: file.path,
        submittable: schema.is_submittable === 1,
        single: schema.issingle === 1,
        fields: fields
          .map((f) => (f as Record<string, unknown>).fieldname)
          .filter((f): f is string => typeof f === 'string')
          .slice(0, 200),
      });

      if (controller) {
        addEdge(controller, entity, 'frappe:implements_doctype', 1.0);
        // Saving a document runs these on its controller, under the event name a hooks.py handler uses.
        for (const method of lifecycle.all(controller) as { id: string; name: string }[]) {
          if (!LIFECYCLE_EVENTS.has(method.name)) continue;
          const event = addEntity('doc_event', `${schema.name}:${method.name}`, null, {
            doctype: schema.name,
            event: method.name,
            aliases: [method.name, schema.name, `${schema.name} ${method.name}`],
            lifecycle: true,
            wildcard: false,
            path: file.path,
          });
          addEdge(entity, event, 'frappe:fires', 1.0);
          addEdge(event, method.id, 'frappe:dispatches', 1.0, { role: 'controller' });
        }
      }

      // Link fields to the DocTypes they point at.
      for (const f of fields as Record<string, unknown>[]) {
        if (f.fieldtype !== 'Link' || typeof f.options !== 'string') continue;
        addEdge(entity, entityId(FRAMEWORK, 'doctype', f.options), 'frappe:links', 0.9, {
          field: f.fieldname,
        });
      }
    } catch (error) {
      result.notes.push(`${file.path}: ${(error as Error).message}`);
    }
  }

  // -------------------------------------------------------------- hooks.py
  const parser = allHooks.length
    ? await FileParser.create([
        {
          id: 'python',
          grammarPath,
          nativeGrammar: { bindingRoot: '../..', module: 'tree-sitter-python' },
          extract: () => ({ scopes: [], symbols: [], bindings: [], refs: [], imports: [] }),
        },
      ])
    : null;

  try {
    for (const file of allHooks) {
      let source: string;
      try {
        source = readFileSync(join(root, file.path), 'utf8');
      } catch {
        continue;
      }

      const assignments = parseModuleAssignments(parser!, file.path, source);
      const overrideMap = dict(assignments.override_doctype_class);
      const extensionMap = dict(assignments.extend_doctype_class);
      for (const doctype of new Set([...Object.keys(overrideMap), ...Object.keys(extensionMap)])) {
        const override = overrideMap[doctype];
        contributions.push({
          path: file.path,
          app: file.path.split('/').at(-2) ?? '',
          doctype,
          ...(typeof override === 'string' ? { override } : {}),
          extensions: toList(extensionMap[doctype]),
        });
      }

      // doc_events: { DocType: { event: handler | [handlers] } }
      for (const [doctype, events] of Object.entries(dict(assignments.doc_events))) {
        if (typeof events !== 'object' || events === null || Array.isArray(events)) continue;
        for (const [event, handlers] of Object.entries(events as Record<string, unknown>)) {
          const name = `${doctype}:${event}`;
          const entity = addEntity('doc_event', name, null, {
            doctype,
            event,
            // Asked for as `on_trash`, by the DocType, or as `DocType on_trash`.
            aliases: [event, doctype, `${doctype} ${event}`],
            lifecycle: LIFECYCLE_EVENTS.has(event),
            // `*` means every DocType, which is a far bigger blast radius than
            // a single one and worth flagging rather than flattening.
            wildcard: doctype === '*',
            path: file.path,
          });

          // The DocType fires its own lifecycle event.
          if (doctype !== '*') {
            addEdge(entityId(FRAMEWORK, 'doctype', doctype), entity, 'frappe:fires', 1.0);
          }

          for (const handler of toList(handlers)) {
            const target = resolver.resolve(handler);
            if (!target) {
              result.notes.push(`${file.path}: doc_events ${name} -> ${handler} unresolved`);
              continue;
            }
            addEdge(entity, target.id, 'frappe:dispatches', target.confidence, { handler });
          }
        }
      }

      // scheduler_events: { frequency: [handlers] } with a nested cron map.
      for (const [frequency, value] of Object.entries(dict(assignments.scheduler_events))) {
        const groups: [string, unknown][] =
          frequency === 'cron' && typeof value === 'object' && value !== null && !Array.isArray(value)
            ? Object.entries(value as Record<string, unknown>).map(([expr, v]) => [`cron:${expr}`, v])
            : [[frequency, value]];

        for (const [label, handlers] of groups) {
          const entity = addEntity('scheduled_job', label, null, {
            frequency: label,
            path: file.path,
            ...(label.startsWith('cron:') ? { aliases: ['cron', label.slice(5)] } : {}),
          });
          for (const handler of toList(handlers)) {
            const target = resolver.resolve(handler);
            if (!target) {
              result.notes.push(`${file.path}: scheduler ${label} -> ${handler} unresolved`);
              continue;
            }
            addEdge(entity, target.id, 'frappe:dispatches', target.confidence, { handler });
          }
        }
      }

      // override_whitelisted_methods: { original: replacement }. The original is
      // usually in an app that is not indexed, so it is an entity of its own.
      for (const [original, replacement] of Object.entries(dict(assignments.override_whitelisted_methods))) {
        if (typeof replacement !== 'string') continue;
        const to = resolver.resolve(replacement);
        if (!to || to.confidence < 0.5) {
          result.notes.push(
            `${file.path}: override_whitelisted_methods ${original} -> ${replacement} unresolved`,
          );
          continue;
        }
        const override = addEntity('method_override', original, null, {
          path: file.path,
          handler: replacement,
          aliases: ['override_whitelisted_methods'],
        });
        addEdge(override, to.id, 'frappe:dispatches', to.confidence, { handler: replacement });
        const from = resolver.resolve(original);
        if (from && from.confidence >= 0.5 && from.id !== to.id)
          addEdge(from.id, to.id, 'frappe:overrides', Math.min(from.confidence, to.confidence));
      }

      // Every other key, including ones only another app reads: any dotted path
      // in it that names a function here is a handler.
      const facts = new Facts(db, FRAMEWORK);
      for (const [key, value] of Object.entries(assignments)) {
        if (SHAPED_HOOKS.has(key)) continue;
        const known = KNOWN_HOOKS.has(key);
        const handlers = strings(value)
          .filter((item) => item.includes('.'))
          .flatMap((item) => {
            const target = resolver.resolve(item);
            return target && target.confidence >= (known ? 0.5 : 0.8) ? [{ item, target }] : [];
          });
        if (!known && !handlers.length) continue;
        const node = facts.entity(key, file.path + ':' + key, null, {
          value,
          path: file.path,
          aliases: [key],
        });
        for (const { item, target } of handlers) {
          facts.edge(
            node,
            target.id,
            key === 'extend_doctype_class' ? 'extends' : 'dispatches',
            target.confidence,
            { handler: item },
          );
          facts.entry(target.id, key);
        }
      }
      result.entities += facts.entities;
      result.edges += facts.edges;

      // override_doctype_class: { DocType: dotted.Class }
      for (const [doctype, klass] of Object.entries(overrideMap)) {
        if (typeof klass !== 'string') continue;
        const target = resolver.resolve(klass);
        if (target) {
          addEdge(entityId(FRAMEWORK, 'doctype', doctype), target.id, 'frappe:overrides', target.confidence);
          // Also as its own entity, so `override_doctype_class` or the DocType name finds the class.
          const override = addEntity('class_override', doctype, null, {
            doctype,
            class: klass,
            path: file.path,
            aliases: ['override_doctype_class', doctype],
          });
          addEdge(override, target.id, 'frappe:dispatches', target.confidence, { role: 'controller' });
        }
      }
    }
  } finally {
    parser?.close();
  }
  // ------------------------------------------------- whitelisted endpoints
  // `@frappe.whitelist()` marks a function as a callable API endpoint. The
  // decorator is a call reference on the function's own line range.
  const whitelisted = raw
    .query<{ id: string; qname: string; path: string }, []>(
      `SELECT s.id, s.qname, f.path
         FROM refs r
         JOIN files f   ON f.id = r.file_id
         JOIN symbols s ON s.file_id = r.file_id
                       AND s.kind IN ('function','method')
                       AND r.line BETWEEN s.line_start - 3 AND s.line_start
        WHERE r.name = 'whitelist' AND r.receiver = 'frappe'`,
    )
    .all();

  for (const row of whitelisted) {
    const entity = addEntity('whitelisted_method', row.qname, row.id, { path: row.path });
    addEdge(entity, row.id, 'frappe:dispatches', 1.0);
  }

  let appOrder: string[] | undefined;
  if (aux.some((file) => file.path === 'site_config.json'))
    try {
      const declared = JSON.parse(readFileSync(join(root, 'site_config.json'), 'utf8')).installed_apps;
      if (Array.isArray(declared) && declared.every((app) => typeof app === 'string')) appOrder = declared;
    } catch {
      result.notes.push('site_config.json: invalid app order');
    }
  const chains = writeClassChains(db, contributions, appOrder);
  result.entities += chains.entities;
  result.edges += chains.edges;
  result.notes.push(...chains.notes);
  return result;
}

function dedupe(files: AuxFile[]): AuxFile[] {
  const byPath = new Map(files.map((f) => [f.path, f]));
  return [...byPath.values()];
}

function dict(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Every string inside a hook's value, however it is nested. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(strings) : [];
}

function toList(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return [];
}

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

// ---------------------------------------------------------------------------

/**
 * Module-level assignments in hooks.py, as plain JSON.
 *
 * Parsed with the Python grammar rather than by regex: these are nested
 * structures with comments interleaved, and a regex would quietly mis-read them.
 */
export function parseModuleAssignments(
  parser: FileParser,
  path: string,
  source: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  parser.withTree({ path, source, languageId: 'python' }, (root) => {
    collect(root, out);
  });
  return out;
}

function collect(root: Node, out: Record<string, unknown>): void {
  for (const statement of root.namedChildren) {
    if (statement.type !== 'expression_statement') continue;
    const assignment = statement.namedChildren[0];
    if (assignment?.type !== 'assignment') continue;

    const left = field(assignment, 'left');
    const right = field(assignment, 'right');
    if (!left || !right || left.type !== 'identifier') continue;

    const value = literalOf(right);
    if (value !== null) out[left.text] = value;
  }
}

/** Two dict entries for one key (a tuple key and a plain one): handlers from both. */
function mergeLiteral(before: unknown, after: unknown): unknown {
  if (before === undefined) return after;
  const isDict = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isDict(before) || !isDict(after)) return after;
  const out: Record<string, unknown> = { ...before };
  for (const [k, v] of Object.entries(after)) {
    const old = out[k];
    out[k] =
      old === undefined
        ? v
        : isDict(old) && isDict(v)
          ? mergeLiteral(old, v)
          : [...(Array.isArray(old) ? old : [old]), ...(Array.isArray(v) ? v : [v])];
  }
  return out;
}

/** Convert a Python literal node to JSON, or null if it is not literal. */
function literalOf(node: Node): unknown {
  switch (node.type) {
    case 'dictionary': {
      const out: Record<string, unknown> = {};
      for (const pair of node.namedChildren) {
        if (pair.type !== 'pair') continue;
        const key = field(pair, 'key');
        const value = field(pair, 'value');
        if (!key || !value) continue;
        // A tuple key applies the value to each name in it:
        // doc_events = { ("Has Role", "DocShare"): { "validate": ... } }.
        const names =
          key.type === 'tuple'
            ? key.namedChildren.map(stringValue).filter((k): k is string => k !== null)
            : [stringValue(key)].filter((k): k is string => k !== null);
        const literal = literalOf(value);
        for (const name of names) out[name] = mergeLiteral(out[name], literal);
      }
      return out;
    }
    case 'list':
    case 'tuple':
      return node.namedChildren.map((c) => literalOf(c)).filter((v) => v !== null);
    case 'string':
      return stringValue(node);
    case 'integer':
      return Number(node.text);
    case 'true':
      return true;
    case 'false':
      return false;
    default:
      return null;
  }
}

function stringValue(node: Node): string | null {
  if (node.type !== 'string') return null;
  // An interpolated string has no single static value.
  if (node.namedChildren.some((c) => c.type === 'interpolation')) return null;
  return node.namedChildren.find((c) => c.type === 'string_content')?.text ?? '';
}
