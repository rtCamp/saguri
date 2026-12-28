import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GraphDb } from '@saguri/core';
import { Facts, literal, type Call, type Literal } from '../../support/src/facts.ts';
import { scriptString } from '../../support/src/script-strings.ts';
import { DottedPathResolver } from './dotted-path.ts';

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

export function runFrappeFacts(db: GraphDb, root: string) {
  const facts = new Facts(db, 'frappe');
  const resolver = new DottedPathResolver(db);
  const calls = facts.calls([
    'enqueue',
    'enqueue_doc',
    ...REQUESTS,
    'xcall',
    ...DOCTYPE_CALLS,
    'sql',
    'publish_realtime',
    'useSocketEvent',
    'on',
    'DocType',
    'from_',
    'into',
    'update',
    ...DOCUMENT_WRITES,
  ]);
  const documents = new Map<string, string>();
  const eventTargets = db.db
    .prepare("SELECT id,name FROM entities WHERE framework='frappe' AND kind='doc_event' ORDER BY name")
    .all() as { id: string; name: string }[];
  for (const call of calls) {
    const receiver = call.receiver ?? '';
    if (['call', 'xcall'].includes(call.name) && ['frappe', 'frm'].includes(receiver)) {
      const arg = argument(call, 0, 'method');
      for (const method of methodNames(db, arg?.kind === 'object' ? arg.value.method : arg, call.scope)) {
        const target = replacement(db, method) ?? resolver.resolve(method);
        if (target && target.confidence >= 0.5)
          facts.edge(call.owner, target.id, 'calls_method', target.confidence, {
            path: call.path,
            line: call.line,
          });
        else facts.notes.push(`${call.path}:${call.line}: ${method} unresolved`);
      }
    }
    // frappe.enqueue( 'app.module.fn' | fn, ... ): the job runs that function later.
    if (receiver === 'frappe' && call.name === 'enqueue') {
      const target = jobTarget(argument(call, 0, 'method'), call, facts, resolver, root);
      if (target && target.confidence >= 0.5)
        facts.edge(call.owner, target.id, 'calls_method', target.confidence, {
          path: call.path,
          line: call.line,
          enqueued: true,
        });
    }
    // frappe.enqueue_doc( 'Task', name, 'close' ): a method of the DocType's controller.
    if (receiver === 'frappe' && call.name === 'enqueue_doc') {
      const target = db.db
        .prepare(
          "SELECT m.id FROM entities en JOIN symbols c ON c.id=en.defined_by JOIN symbols m ON m.file_id=c.file_id AND m.qname=c.qname||'.'||? WHERE en.framework='frappe' AND en.kind='doctype' AND en.name=?",
        )
        .get(literal(argument(call, 2, 'method')), literal(argument(call, 0, 'doctype'))) as
        | { id: string }
        | undefined;
      if (target)
        facts.edge(call.owner, target.id, 'calls_method', 0.9, {
          path: call.path,
          line: call.line,
          enqueued: true,
        });
    }
    // frappe-ui and frappe-react-sdk on the frontend: call( 'app.module.fn' ),
    // useFrappeGetCall( `${API}.fn` ) and useCall / createResource( { url } ).
    if (FRONTEND.test(call.path) && receiver === '' && REQUESTS.includes(call.name)) {
      const arg = call.args[0];
      for (const written of methodNames(db, arg?.kind === 'object' ? arg.value.url : arg, call.scope)) {
        const target = replacement(db, written) ?? serverMethod(written, resolver, db);
        if (target && target.confidence >= 0.5)
          facts.edge(call.owner, target.id, 'calls_method', target.confidence, {
            path: call.path,
            line: call.line,
          });
      }
    }
    if (receiver === 'frappe.qb' && call.name === 'DocType') {
      const doctype = literal(call.args[0]);
      if (doctype) {
        facts.entity('doctype', doctype);
        if (typeof call.meta.assigns === 'string')
          documents.set(`${call.path}:${call.owner}:${call.meta.assigns}`, doctype);
      } else facts.notes.push(`${call.path}:${call.line}: dynamic query DocType unresolved`);
    }
    if (receiver === 'frappe.qb' && ['from_', 'into', 'update'].includes(call.name)) {
      const argument = call.args[0];
      const name =
        literal(argument) ??
        (argument?.kind === 'expr'
          ? (documents.get(`${call.path}:${call.owner}:${argument.value}`) ??
            String(argument.value).match(/^frappe\.qb\.DocType\((['"])([^'"]+)\1\)$/)?.[2] ??
            null)
          : null);
      if (name)
        facts.edge(call.owner, facts.entity('doctype', name), call.name === 'from_' ? 'reads' : 'writes', 1, {
          path: call.path,
          line: call.line,
        });
      else facts.notes.push(`${call.path}:${call.line}: query DocType unresolved`);
    }
    if (['frappe', 'frappe.db'].includes(receiver) && DOCTYPE_CALLS.includes(call.name)) {
      const doctype = literal(call.args[0]);
      if (doctype) {
        const node = facts.entity('doctype', doctype);
        const writes = ['set_value', 'delete_doc', 'new_doc', 'into'].includes(call.name);
        facts.edge(call.owner, node, writes ? 'writes' : 'reads', 1, { path: call.path, line: call.line });
      }
    }
    if (receiver === 'frappe' && DOCUMENTS.includes(call.name) && typeof call.meta.assigns === 'string') {
      const variable = `${call.path}:${call.owner}:${call.meta.assigns}`;
      const doctype = literal(call.args[0]) ?? doctypeIn(String(call.args[0]?.value));
      if (doctype) documents.set(variable, doctype);
      else documents.delete(variable);
    }
    // frappe.db.sql( 'UPDATE `tabTask` t JOIN `tabProject` p ...' ): only the first table of a changing statement is written.
    if (receiver === 'frappe.db' && call.name === 'sql') {
      const query = argument(call, 0, 'query');
      const sql = String(query?.raw ?? query?.value ?? '');
      const verb = /\b(?:select|insert|replace|update|delete|truncate)\b/i.exec(
        sql.replace(/--.*/g, ''),
      )?.[0];
      const changes = verb && !/select/i.test(verb);
      for (const [index, table] of [
        ...new Set([...sql.matchAll(/`tab([^`{}%]+)`/g)].map((match) => match[1]!)),
      ].entries())
        facts.edge(
          call.owner,
          facts.entity('doctype', table),
          changes && index === 0 ? 'writes' : 'reads',
          1,
          { path: call.path, line: call.line },
        );
    }
    if (receiver === 'frappe' && call.name === 'publish_realtime') {
      const event = literal(argument(call, 0, 'event'));
      if (event)
        facts.edge(call.owner, facts.entity('realtime_event', event), 'fires', 1, {
          path: call.path,
          line: call.line,
        });
    }
    // frappe.realtime.on( 'import_done', showResult ), or React's useSocketEvent: a listener that cannot be named is its caller.
    if ((receiver === 'frappe.realtime' && call.name === 'on') || call.name === 'useSocketEvent') {
      const event = scriptString(db, call.args[0], call.scope);
      if (event && !event.includes('*'))
        facts.edge(
          facts.entity('realtime_event', event),
          facts.callback(call.args[1], call) ?? call.owner,
          'dispatches',
          0.9,
          { path: call.path, line: call.line },
        );
    }
    const doctype =
      documents.get(`${call.path}:${call.owner}:${receiver}`) ??
      (DOCUMENTS.includes(/^frappe\.(\w+)\(/.exec(receiver)?.[1] ?? '')
        ? doctypeIn(receiver.slice(receiver.indexOf('(') + 1))
        : undefined);
    if (doctype && DOCUMENT_WRITES.includes(call.name))
      facts.edge(call.owner, facts.entity('doctype', doctype), 'writes', 1, {
        path: call.path,
        line: call.line,
      });
    const events = (
      {
        save: ['before_validate', 'validate', 'before_save', 'on_update'],
        insert: ['before_insert', 'before_validate', 'validate', 'before_save', 'after_insert', 'on_update'],
        submit: ['before_validate', 'validate', 'before_submit', 'on_update', 'on_submit'],
        cancel: ['before_cancel', 'on_cancel'],
        delete: ['on_trash', 'after_delete'],
      } as Record<string, string[]>
    )[call.name];
    if (doctype && events)
      for (const entity of eventTargets) {
        const [target, event] = entity.name.split(':');
        if ((target === doctype || target === '*') && events.includes(event!))
          facts.edge(call.owner, entity.id, 'doc_event', target === '*' ? 0.6 : 0.8, {
            condition: 'document operation succeeds; hooks depend on installed apps',
            path: call.path,
            line: call.line,
          });
      }
    if (receiver === 'frappe.ui.form' && call.name === 'on') {
      const name = literal(call.args[0]);
      if (name) {
        facts.entity('client_script', call.path, call.owner, { doctype: name });
        facts.entry(call.owner, 'client_handler');
      }
    }
  }
  for (const file of facts.files('*patches.txt')) {
    const lines = readFileSync(join(root, file.path), 'utf8').split('\n');
    let phase = 'pre_model_sync';
    for (const line of lines) {
      const value = line.replace(/#.*/, '').trim();
      if (!value) continue;
      if (value.startsWith('[')) {
        phase = value.slice(1, -1);
        continue;
      }
      const target = resolver.resolve(`${value}.execute`);
      const node = facts.entity('patch', value, target?.id ?? null, { phase, path: file.path });
      if (target && target.confidence >= 0.5) {
        facts.edge(node, target.id, 'dispatches', target.confidence);
        facts.entry(target.id, 'patch');
      }
    }
  }
  for (const file of facts.files('*doctype/*/*.json')) {
    try {
      const schema = JSON.parse(readFileSync(join(root, file.path), 'utf8'));
      if (schema.doctype !== 'DocType') continue;
      const node = facts.entity('doctype', schema.name, resolver.controllerFor(file.path, schema.name), {
        ...schema,
        path: file.path,
        summary: schema.description ?? '',
      });
      for (const field of schema.fields ?? []) {
        if (
          ['Link', 'Table', 'Table MultiSelect'].includes(field.fieldtype) &&
          typeof field.options === 'string'
        )
          facts.edge(node, facts.entity('doctype', field.options), 'links', 1, {
            field: field.fieldname,
            fieldtype: field.fieldtype,
            description: field.description ?? '',
          });
        if (field.fieldtype === 'Dynamic Link')
          facts.edge(node, facts.entity('dynamic_link', `${schema.name}.${field.fieldname}`), 'links', 0.5, {
            field: field.fieldname,
            depends_on: field.options,
            condition: 'target is stored in a document field',
          });
      }
    } catch (error) {
      facts.notes.push(`${file.path}: ${(error as Error).message}`);
    }
  }
  return { entities: facts.entities, edges: facts.edges, notes: facts.notes };
}

const FRONTEND = /\.(?:js|jsx|ts|tsx|vue)$/;
const REQUESTS = [
  'call',
  'useCall',
  'createResource',
  'createListResource',
  'useFrappeGetCall',
  'useFrappePostCall',
  'useFrappePutCall',
  'useFrappeDeleteCall',
];

/** The DocType a document call is written with: `"Task", name`, `{**values, "doctype": "Task"}`, `dict(doctype="Task")` or `doctype="Task"`. */
function doctypeIn(args: string): string | undefined {
  return /^\s*(?:(?:\{|dict\()?\s*(?:\*\*\w+\s*,\s*)*["']?doctype["']?\s*[:=]\s*)?(["'])([^"']+)\1\s*(?:[,)}]|$)/.exec(
    args,
  )?.[2];
}

/** The method names a frontend argument can hold: one, or both sides of `open ? 'app.close' : 'app.reopen'`. */
function methodNames(db: GraphDb, arg: Literal | undefined, scope: number): string[] {
  const branches =
    arg?.kind === 'expr' ? /\?\s*([^?:]+?)\s*:\s*([^?:]+?)\s*$/.exec(String(arg.value))?.slice(1) : undefined;
  return (branches?.map((value) => ({ kind: 'expr', value })) ?? [arg])
    .flatMap((value) => scriptString(db, value, scope) ?? [])
    .filter((name) => !name.includes('*'));
}

/** What `override_whitelisted_methods` runs in place of a method. */
function replacement(db: GraphDb, name: string): { id: string; confidence: number } | undefined {
  return db.db
    .prepare(
      "SELECT e.dst AS id, e.confidence FROM entities en JOIN edges e ON e.src = en.id AND e.type = 'frappe:dispatches' WHERE en.kind = 'method_override' AND en.name = ?",
    )
    .get(name) as { id: string; confidence: number } | undefined;
}

/**
 * The server method a frontend request names: `app.module.fn`, or a URL
 * `/api/method/app.module.fn` or `/api/v2/method/DocType/method` (a method on
 * that DocType's controller, whose class is the DocType name without spaces).
 */
function serverMethod(
  written: string,
  resolver: DottedPathResolver,
  db: GraphDb,
): { id: string; confidence: number } | null {
  const path = written.replace(/^\/?api\/(?:v2\/)?method\//, '');
  const slash = path.lastIndexOf('/');
  if (slash > 0) {
    const klass = path.slice(0, slash).replace(/\s+/g, '');
    const row = db.db
      .prepare(
        "SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.qname = ? AND f.lang = 'python' LIMIT 2",
      )
      .all(`${klass}.${path.slice(slash + 1)}`) as { id: string }[];
    return row.length === 1 ? { id: row[0]!.id, confidence: 0.9 } : null;
  }
  return /^[A-Za-z_][\w.]*\.[A-Za-z_]\w*$/.test(path) ? resolver.resolve(path) : null;
}

/** A Python argument by keyword, `method="app.fn"`, or by position. */
function argument(call: Call, index: number, keyword: string): Literal | undefined {
  const written = call.args
    .map((arg) => new RegExp(`^${keyword}\\s*=\\s*(.*)$`, 's').exec(String(arg.value))?.[1])
    .find(Boolean);
  if (!written) return call.args[index];
  const quoted = /^("""|'''|"|')(.*)\1$/s.exec(written);
  return quoted ? { kind: 'string', value: quoted[2] } : { kind: 'expr', value: written };
}

/** The function a job names: a dotted path or a constant holding one, `self.method`, or a function here or in an imported module. */
function jobTarget(
  job: Literal | undefined,
  call: Call,
  facts: Facts,
  resolver: DottedPathResolver,
  root: string,
): { id: string; confidence: number } | null {
  if (!job) return null;
  const dotted = literal(job);
  if (dotted) return resolver.resolve(dotted);
  const name = String(job.value);
  if (!/^[A-Za-z_][\w.]*$/.test(name)) return null;
  const [head, ...rest] = name.split('.') as [string, ...string[]];
  const owner = facts.db.db.prepare('SELECT qname, signature FROM symbols WHERE id = ?').get(call.owner) as {
    qname: string;
    signature: string | null;
  };
  // A parameter hides whatever else has its name.
  if (head !== 'self' && new RegExp(`[(,]\\s*\\**${head}\\b`).test(owner.signature ?? '')) return null;
  const from = facts.db.db
    .prepare(
      "SELECT b.source_module AS module, b.target_qname AS name FROM bindings b JOIN scopes sc ON sc.id = b.scope_id JOIN files f ON f.id = sc.file_id WHERE f.path = ? AND b.local_name = ? AND b.kind = 'import'",
    )
    .get(call.path, head) as { module: string; name: string } | undefined;
  if (from) {
    // `from .jobs import close`: each dot is one folder up from this file.
    from.module = from.module
      .replace(/^\.+/, (dots) => call.path.split('/').slice(0, -dots.length).join('.') + '.')
      .replace(/\.$/, '');
    const target = resolver.resolve([from.module, from.name, ...rest].join('.'));
    if (target && target.confidence >= 0.8) return target;
  }
  const declared = from ? facts.files(`*${from.module.replaceAll('.', '/')}.py`)[0]?.path : call.path;
  const held = declared ? moduleString(root, declared, from?.name ?? head) : null;
  if (held) return resolver.resolve(held);
  if (from) return null;
  const here = facts.db.db
    .prepare(
      "SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.qname = ? AND s.kind IN ('function', 'method')",
    )
    .get(call.path, name.replace(/^self(?=\.)/, owner.qname.split('.')[0]!)) as { id: string } | undefined;
  return here ? { id: here.id, confidence: 0.9 } : null;
}

/** A string constant written at the top level of a Python file, not one inside a function. */
function moduleString(root: string, path: string, name: string): string | null {
  let source: string;
  try {
    source = readFileSync(join(root, path), 'utf8');
  } catch {
    return null;
  }
  return new RegExp(`^${name}\\s*=\\s*(['"])([^'"]+)\\1`, 'm').exec(source)?.[2] ?? null;
}
