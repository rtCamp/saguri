import { literal, type Call, type Facts } from '../../support/src/facts.ts';
import { argument } from './methods.ts';

/** Calls on `frappe` or `frappe.db` whose first argument names a DocType. */
const DOCTYPE_CALLS = [
  'get_doc',
  'get_cached_doc',
  'get_last_doc',
  'get_single',
  'get_all',
  'get_list',
  'get_value',
  'get_cached_value',
  'get_single_value',
  'count',
  'exists',
  'set_value',
  'delete_doc',
  'new_doc',
];
/** Calls that return a document, whose later `.save()` writes its DocType. */
const DOCUMENTS = ['get_doc', 'get_last_doc', 'get_single', 'new_doc'];
const DOCUMENT_WRITES = ['save', 'insert', 'submit', 'cancel', 'delete', 'db_set'];

/** The controller events each document call runs, in order. */
const EVENTS: Record<string, string[]> = {
  save: ['before_validate', 'validate', 'before_save', 'on_update'],
  insert: ['before_insert', 'before_validate', 'validate', 'before_save', 'after_insert', 'on_update'],
  submit: ['before_validate', 'validate', 'before_submit', 'on_update', 'on_submit'],
  cancel: ['before_cancel', 'on_cancel'],
  delete: ['on_trash', 'after_delete'],
};

const siteOf = (call: Call) => ({ path: call.path, line: call.line });

/**
 * Reads and writes of DocTypes: `frappe.get_all( 'Task' )`, the query builder,
 * SQL, and `doc.save()` on a variable that was given a document earlier.
 */
export class Documents {
  static readonly CALLS = [...DOCTYPE_CALLS, 'sql', 'DocType', 'from_', 'into', 'update', ...DOCUMENT_WRITES];
  readonly #facts: Facts;
  /** The DocType each variable holds, by the file, function and name it was assigned in. */
  readonly #held = new Map<string, string>();
  readonly #events: { id: string; name: string }[];

  constructor(facts: Facts) {
    this.#facts = facts;
    this.#events = facts.db.db
      .prepare("SELECT id,name FROM entities WHERE framework='frappe' AND kind='doc_event' ORDER BY name")
      .all() as { id: string; name: string }[];
  }

  read(call: Call): void {
    const receiver = call.receiver ?? '';
    if (receiver === 'frappe.qb') this.#readQueryBuilder(call);
    if (['frappe', 'frappe.db'].includes(receiver) && DOCTYPE_CALLS.includes(call.name)) {
      const doctype = literal(call.args[0]);
      const writes = ['set_value', 'delete_doc', 'new_doc'].includes(call.name);
      if (doctype) this.#link(call, doctype, writes ? 'writes' : 'reads');
    }
    if (receiver === 'frappe' && DOCUMENTS.includes(call.name)) this.#holdDocument(call);
    if (receiver === 'frappe.db' && call.name === 'sql') this.#readSql(call);
    if (DOCUMENT_WRITES.includes(call.name)) this.#readDocumentWrite(call, receiver);
  }

  #link(call: Call, doctype: string, edge: 'reads' | 'writes'): void {
    this.#facts.edge(call.owner, this.#facts.entity('doctype', doctype), edge, 1, siteOf(call));
  }

  #readQueryBuilder(call: Call): void {
    const facts = this.#facts;
    if (call.name === 'DocType') {
      const doctype = literal(call.args[0]);
      if (doctype) {
        facts.entity('doctype', doctype);
        if (typeof call.meta.assigns === 'string') this.#held.set(variable(call, call.meta.assigns), doctype);
      } else facts.notes.push(`${call.path}:${call.line}: dynamic query DocType unresolved`);
    }
    if (!['from_', 'into', 'update'].includes(call.name)) return;
    const table = call.args[0];
    const name =
      literal(table) ??
      (table?.kind === 'expr'
        ? (this.#held.get(variable(call, String(table.value))) ??
          String(table.value).match(/^frappe\.qb\.DocType\((['"])([^'"]+)\1\)$/)?.[2])
        : null);
    if (name) this.#link(call, name, call.name === 'from_' ? 'reads' : 'writes');
    else facts.notes.push(`${call.path}:${call.line}: query DocType unresolved`);
  }

  #holdDocument(call: Call): void {
    if (typeof call.meta.assigns !== 'string') return;
    const doctype = literal(call.args[0]) ?? doctypeIn(String(call.args[0]?.value));
    if (doctype) this.#held.set(variable(call, call.meta.assigns), doctype);
    else this.#held.delete(variable(call, call.meta.assigns));
  }

  /** frappe.db.sql( 'UPDATE `tabTask` t JOIN `tabProject` p ...' ): only the first table of a changing statement is written. */
  #readSql(call: Call): void {
    const query = argument(call, 0, 'query');
    const sql = String(query?.raw ?? query?.value ?? '');
    const verb = /\b(?:select|insert|replace|update|delete|truncate)\b/i.exec(sql.replace(/--.*/g, ''))?.[0];
    const changes = verb && !/select/i.test(verb);
    const tables = new Set([...sql.matchAll(/`tab([^`{}%]+)`/g)].map((match) => match[1]!));
    for (const [index, table] of [...tables].entries())
      this.#link(call, table, changes && index === 0 ? 'writes' : 'reads');
  }

  /** `doc.save()`, or `frappe.get_doc( 'Task', name ).save()`: a write, and the events it runs. */
  #readDocumentWrite(call: Call, receiver: string): void {
    const doctype =
      this.#held.get(variable(call, receiver)) ??
      (DOCUMENTS.includes(/^frappe\.(\w+)\(/.exec(receiver)?.[1] ?? '')
        ? doctypeIn(receiver.slice(receiver.indexOf('(') + 1))
        : undefined);
    if (!doctype) return;
    this.#link(call, doctype, 'writes');
    const events = EVENTS[call.name] ?? [];
    for (const entity of this.#events) {
      const [target, event] = entity.name.split(':');
      if ((target === doctype || target === '*') && events.includes(event!))
        this.#facts.edge(call.owner, entity.id, 'doc_event', target === '*' ? 0.6 : 0.8, {
          condition: 'document operation succeeds; hooks depend on installed apps',
          ...siteOf(call),
        });
    }
  }
}

const variable = (call: Call, name: string) => `${call.path}:${call.owner}:${name}`;

/** The DocType a document call is written with: `"Task", name`, `{**values, "doctype": "Task"}`, `dict(doctype="Task")` or `doctype="Task"`. */
function doctypeIn(args: string): string | undefined {
  return /^\s*(?:(?:\{|dict\()?\s*(?:\*\*\w+\s*,\s*)*["']?doctype["']?\s*[:=]\s*)?(["'])([^"']+)\1\s*(?:[,)}]|$)/.exec(
    args,
  )?.[2];
}
