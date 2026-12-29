import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { type GraphDb, entityId } from '@saguri/core';
import { FileParser } from '@saguri/parse';
import { Facts } from '../../support/src/facts.ts';
import { writeClassChains, type ClassContribution } from './class-chains.ts';
import { DottedPathResolver } from './dotted-path.ts';
import { parseModuleAssignments } from './hooks-file.ts';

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

interface AuxFile {
  id: number;
  path: string;
}
interface Target {
  id: string;
  confidence: number;
}
type Meta = Record<string, unknown>;
type Assignments = Record<string, unknown>;

export async function runFrappePass(db: GraphDb, root: string) {
  const pass = new FrappePass(db, root);
  await pass.run();
  return { entities: pass.entities, edges: pass.edges, notes: pass.notes };
}

class FrappePass {
  entities = 0;
  edges = 0;
  readonly notes: string[] = [];
  readonly #db: GraphDb;
  readonly #root: string;
  readonly #resolver: DottedPathResolver;
  readonly #contributions: ClassContribution[] = [];
  readonly #seen = new Set<string>();
  readonly #insertEntity;
  readonly #insertEdge;

  constructor(db: GraphDb, root: string) {
    const raw = db.db;
    for (const role of ['fires', 'dispatches']) {
      raw.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', [`frappe:${role}`, role]);
      raw.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', [`frappe:${role}`, 8]);
    }
    this.#db = db;
    this.#root = root;
    this.#insertEntity = raw.prepare(
      `INSERT INTO entities (id, framework, kind, name, defined_by, meta)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET meta = excluded.meta,
       defined_by = COALESCE(excluded.defined_by, defined_by)`,
    );
    this.#insertEdge = raw.prepare(
      `INSERT INTO edges (src, dst, type, confidence, weight, meta)
     VALUES (?, ?, ?, ?, 1.0, ?)
     ON CONFLICT(src, dst, type) DO UPDATE SET weight = weight + 1.0,
       confidence = MAX(confidence, excluded.confidence)`,
    );
    this.#resolver = new DottedPathResolver(db);
  }

  async run(): Promise<void> {
    const aux = this.#db.db
      .query<AuxFile, []>(`SELECT id, path FROM files WHERE lang IS NULL AND provenance <> 'test'`)
      .all();
    this.#readDoctypes(aux.filter((f) => /\/doctype\/[^/]+\/[^/]+\.json$/.test(f.path)));

    // hooks.py is Python, so it is also indexed as source; read it from the
    // auxiliary list or fall back to the source list.
    const fromSource = this.#db.db
      .query<AuxFile, []>(`SELECT id, path FROM files WHERE path LIKE '%hooks.py' AND provenance <> 'test'`)
      .all();
    await this.#readHooksFiles(dedupe([...aux.filter((f) => f.path.endsWith('hooks.py')), ...fromSource]));

    this.#readWhitelisted();
    const chains = writeClassChains(this.#db, this.#contributions, this.#installedApps(aux));
    this.entities += chains.entities;
    this.edges += chains.edges;
    this.notes.push(...chains.notes);
  }

  #addEntity(kind: string, name: string, definedBy: string | null, meta: Meta): string {
    const id = entityId(FRAMEWORK, kind, name);
    if (!this.#seen.has(id)) {
      this.#seen.add(id);
      this.entities++;
    }
    this.#insertEntity.run(id, FRAMEWORK, kind, name, definedBy, JSON.stringify(meta));
    return id;
  }

  #addEdge(src: string, dst: string, type: string, confidence: number, meta: Meta = {}): void {
    this.#insertEdge.run(src, dst, type, confidence, JSON.stringify(meta));
    this.edges++;
  }

  #readDoctypes(files: AuxFile[]): void {
    // The methods of a class and of its bases, the nearest one of each name.
    // CROSS JOIN keeps the order as written: SQLite otherwise starts from every symbol in the index.
    const lifecycle = this.#db.db
      .prepare(`WITH RECURSIVE up(id, depth) AS (SELECT ?, 0 UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type = 'extends' WHERE up.depth < 12)
    SELECT m.id, m.name, MIN(up.depth) FROM up CROSS JOIN symbols c ON c.id = up.id CROSS JOIN symbols m ON m.file_id = c.file_id AND m.kind = 'method' AND m.qname = c.qname || '.' || m.name GROUP BY m.name`);

    for (const file of files) {
      try {
        const schema = JSON.parse(readFileSync(join(this.#root, file.path), 'utf8')) as Meta;
        if (schema.doctype !== 'DocType' || typeof schema.name !== 'string') continue;
        const controller = this.#resolver.controllerFor(file.path, schema.name);
        const entity = this.#addDoctype(file, schema.name, schema, controller);
        if (controller) {
          const methods = lifecycle.all(controller) as { id: string; name: string }[];
          this.#addLifecycle(file, schema.name, entity, methods);
        }
        this.#linkFields(entity, schema);
      } catch (error) {
        this.notes.push(`${file.path}: ${(error as Error).message}`);
      }
    }
  }

  #addDoctype(file: AuxFile, name: string, schema: Meta, controller: string | null): string {
    const entity = this.#addEntity('doctype', name, controller, {
      module: schema.module ?? null,
      path: file.path,
      submittable: schema.is_submittable === 1,
      single: schema.issingle === 1,
      fields: fieldsOf(schema)
        .map((f) => f.fieldname)
        .filter((f): f is string => typeof f === 'string')
        .slice(0, 200),
    });
    if (controller) this.#addEdge(controller, entity, 'frappe:implements_doctype', 1.0);
    return entity;
  }

  /** Saving a document runs these on its controller, under the event name a hooks.py handler uses. */
  #addLifecycle(
    file: AuxFile,
    doctype: string,
    entity: string,
    methods: { id: string; name: string }[],
  ): void {
    for (const method of methods) {
      if (!LIFECYCLE_EVENTS.has(method.name)) continue;
      const event = this.#addEntity('doc_event', `${doctype}:${method.name}`, null, {
        doctype,
        event: method.name,
        aliases: [method.name, doctype, `${doctype} ${method.name}`],
        lifecycle: true,
        wildcard: false,
        path: file.path,
      });
      this.#addEdge(entity, event, 'frappe:fires', 1.0);
      this.#addEdge(event, method.id, 'frappe:dispatches', 1.0, { role: 'controller' });
    }
  }

  /** Link fields to the DocTypes they point at. */
  #linkFields(entity: string, schema: Meta): void {
    for (const f of fieldsOf(schema)) {
      if (f.fieldtype !== 'Link' || typeof f.options !== 'string') continue;
      this.#addEdge(entity, entityId(FRAMEWORK, 'doctype', f.options), 'frappe:links', 0.9, {
        field: f.fieldname,
      });
    }
  }

  async #readHooksFiles(files: AuxFile[]): Promise<void> {
    if (!files.length) return;
    const parser = await FileParser.create([
      {
        id: 'python',
        grammarPath,
        nativeGrammar: { bindingRoot: '../..', module: 'tree-sitter-python' },
        extract: () => ({ scopes: [], symbols: [], bindings: [], refs: [], imports: [] }),
      },
    ]);
    try {
      for (const { path } of files) {
        let source: string;
        try {
          source = readFileSync(join(this.#root, path), 'utf8');
        } catch {
          continue;
        }
        const assignments = parseModuleAssignments(parser, path, source);
        this.#collectClassContributions(path, assignments);
        this.#readDocEvents(path, assignments);
        this.#readSchedulerEvents(path, assignments);
        this.#readMethodOverrides(path, assignments);
        this.#readOtherHooks(path, assignments);
        this.#readClassOverrides(path, assignments);
      }
    } finally {
      parser.close();
    }
  }

  #collectClassContributions(path: string, assignments: Assignments): void {
    const overrides = dict(assignments.override_doctype_class);
    const extensions = dict(assignments.extend_doctype_class);
    for (const doctype of new Set([...Object.keys(overrides), ...Object.keys(extensions)])) {
      const override = overrides[doctype];
      this.#contributions.push({
        path,
        app: path.split('/').at(-2) ?? '',
        doctype,
        ...(typeof override === 'string' ? { override } : {}),
        extensions: toList(extensions[doctype]),
      });
    }
  }

  /** doc_events: { DocType: { event: handler | [handlers] } } */
  #readDocEvents(path: string, assignments: Assignments): void {
    for (const [doctype, events] of Object.entries(dict(assignments.doc_events)))
      for (const [event, handlers] of Object.entries(dict(events))) {
        const name = `${doctype}:${event}`;
        const entity = this.#addEntity('doc_event', name, null, {
          doctype,
          event,
          // Asked for as `on_trash`, by the DocType, or as `DocType on_trash`.
          aliases: [event, doctype, `${doctype} ${event}`],
          lifecycle: LIFECYCLE_EVENTS.has(event),
          // `*` means every DocType, which is a far bigger blast radius than
          // a single one and worth flagging rather than flattening.
          wildcard: doctype === '*',
          path,
        });
        // The DocType fires its own lifecycle event.
        if (doctype !== '*')
          this.#addEdge(entityId(FRAMEWORK, 'doctype', doctype), entity, 'frappe:fires', 1.0);
        this.#dispatchTo(entity, handlers, `${path}: doc_events ${name}`);
      }
  }

  /** scheduler_events: { frequency: [handlers] } with a nested cron map. */
  #readSchedulerEvents(path: string, assignments: Assignments): void {
    for (const [frequency, value] of Object.entries(dict(assignments.scheduler_events))) {
      const crons = frequency === 'cron' && !Array.isArray(value) && typeof value === 'object' && value;
      const groups: [string, unknown][] = crons
        ? Object.entries(crons).map(([expr, handlers]) => [`cron:${expr}`, handlers])
        : [[frequency, value]];
      for (const [label, handlers] of groups) {
        const entity = this.#addEntity('scheduled_job', label, null, {
          frequency: label,
          path,
          ...(label.startsWith('cron:') ? { aliases: ['cron', label.slice(5)] } : {}),
        });
        this.#dispatchTo(entity, handlers, `${path}: scheduler ${label}`);
      }
    }
  }

  #dispatchTo(entity: string, handlers: unknown, where: string): void {
    for (const handler of toList(handlers)) {
      const target = this.#resolver.resolve(handler);
      if (target) this.#addEdge(entity, target.id, 'frappe:dispatches', target.confidence, { handler });
      else this.notes.push(`${where} -> ${handler} unresolved`);
    }
  }

  /**
   * override_whitelisted_methods: { original: replacement }. The original is
   * usually in an app that is not indexed, so it is an entity of its own.
   */
  #readMethodOverrides(path: string, assignments: Assignments): void {
    for (const [original, replacement] of Object.entries(dict(assignments.override_whitelisted_methods))) {
      if (typeof replacement !== 'string') continue;
      const to = this.#resolver.resolve(replacement);
      if (!to || to.confidence < 0.5) {
        this.notes.push(`${path}: override_whitelisted_methods ${original} -> ${replacement} unresolved`);
        continue;
      }
      const override = this.#addEntity('method_override', original, null, {
        path,
        handler: replacement,
        aliases: ['override_whitelisted_methods'],
      });
      this.#addEdge(override, to.id, 'frappe:dispatches', to.confidence, { handler: replacement });
      const from = this.#resolver.resolve(original);
      if (from && from.confidence >= 0.5 && from.id !== to.id)
        this.#addEdge(from.id, to.id, 'frappe:overrides', Math.min(from.confidence, to.confidence));
    }
  }

  /**
   * Every other key, including ones only another app reads: any dotted path
   * in it that names a function here is a handler.
   */
  #readOtherHooks(path: string, assignments: Assignments): void {
    const facts = new Facts(this.#db, FRAMEWORK);
    for (const [key, value] of Object.entries(assignments)) {
      if (SHAPED_HOOKS.has(key)) continue;
      const known = KNOWN_HOOKS.has(key);
      const handlers = this.#handlersIn(value, known ? 0.5 : 0.8);
      if (!known && !handlers.length) continue;
      const node = facts.entity(key, path + ':' + key, null, { value, path, aliases: [key] });
      const edge = key === 'extend_doctype_class' ? 'extends' : 'dispatches';
      for (const { handler, target } of handlers) {
        facts.edge(node, target.id, edge, target.confidence, { handler });
        facts.entry(target.id, key);
      }
    }
    this.entities += facts.entities;
    this.edges += facts.edges;
  }

  #handlersIn(value: unknown, atLeast: number): { handler: string; target: Target }[] {
    return strings(value)
      .filter((item) => item.includes('.'))
      .flatMap((handler) => {
        const target = this.#resolver.resolve(handler);
        return target && target.confidence >= atLeast ? [{ handler, target }] : [];
      });
  }

  /** override_doctype_class: { DocType: dotted.Class } */
  #readClassOverrides(path: string, assignments: Assignments): void {
    for (const [doctype, klass] of Object.entries(dict(assignments.override_doctype_class))) {
      const target = typeof klass === 'string' ? this.#resolver.resolve(klass) : null;
      if (!target) continue;
      this.#addEdge(
        entityId(FRAMEWORK, 'doctype', doctype),
        target.id,
        'frappe:overrides',
        target.confidence,
      );
      // Also as its own entity, so `override_doctype_class` or the DocType name finds the class.
      const override = this.#addEntity('class_override', doctype, null, {
        doctype,
        class: klass,
        path,
        aliases: ['override_doctype_class', doctype],
      });
      this.#addEdge(override, target.id, 'frappe:dispatches', target.confidence, { role: 'controller' });
    }
  }

  /**
   * `@frappe.whitelist()` marks a function as a callable API endpoint. The
   * decorator is a call reference on the function's own line range.
   */
  #readWhitelisted(): void {
    const whitelisted = this.#db.db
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
      const entity = this.#addEntity('whitelisted_method', row.qname, row.id, { path: row.path });
      this.#addEdge(entity, row.id, 'frappe:dispatches', 1.0);
    }
  }

  /** The order the site installed its apps in, which decides whose class override wins. */
  #installedApps(aux: AuxFile[]): string[] | undefined {
    if (!aux.some((file) => file.path === 'site_config.json')) return undefined;
    try {
      const declared = JSON.parse(readFileSync(join(this.#root, 'site_config.json'), 'utf8')).installed_apps;
      if (Array.isArray(declared) && declared.every((app) => typeof app === 'string')) return declared;
    } catch {
      this.notes.push('site_config.json: invalid app order');
    }
    return undefined;
  }
}

function fieldsOf(schema: Meta): Meta[] {
  return Array.isArray(schema.fields) ? (schema.fields as Meta[]) : [];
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
