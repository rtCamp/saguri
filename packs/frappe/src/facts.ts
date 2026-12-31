import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GraphDb } from '@saguri/core';
import { Facts, literal, type Call } from '../../support/src/facts.ts';
import { scriptString } from '../../support/src/script-strings.ts';
import { Documents } from './documents.ts';
import { DottedPathResolver } from './dotted-path.ts';
import { argument, METHOD_CALLS, readMethodCall } from './methods.ts';

export function runFrappeFacts(db: GraphDb, root: string) {
  const facts = new Facts(db, 'frappe');
  const resolver = new DottedPathResolver(db);
  const documents = new Documents(facts);
  const names = [...METHOD_CALLS, ...Documents.CALLS, 'publish_realtime', 'useSocketEvent', 'on'];
  for (const call of facts.calls(names)) {
    readMethodCall(call, facts, resolver);
    documents.read(call);
    readRealtime(call, facts);
    if (call.receiver === 'frappe.ui.form' && call.name === 'on') readClientScript(call, facts);
  }
  readPatches(facts, resolver, root);
  readSchemas(facts, resolver, root);
  return { entities: facts.entities, edges: facts.edges, notes: facts.notes };
}

function readRealtime(call: Call, facts: Facts): void {
  const site = { path: call.path, line: call.line };
  if (call.receiver === 'frappe' && call.name === 'publish_realtime') {
    const event = literal(argument(call, 0, 'event'));
    if (event) facts.edge(call.owner, facts.entity('realtime_event', event), 'fires', 1, site);
  }
  // frappe.realtime.on( 'import_done', showResult ), or React's useSocketEvent: a listener that cannot be named is its caller.
  if ((call.receiver === 'frappe.realtime' && call.name === 'on') || call.name === 'useSocketEvent') {
    const event = scriptString(facts.db, call.args[0], call.scope);
    if (!event || event.includes('*')) return;
    const listener = facts.callback(call.args[1], call) ?? call.owner;
    facts.edge(facts.entity('realtime_event', event), listener, 'dispatches', 0.9, site);
  }
}

/** `frappe.ui.form.on( 'Task', { ... } )`: the file's form handlers for a DocType. */
function readClientScript(call: Call, facts: Facts): void {
  const doctype = literal(call.args[0]);
  if (!doctype) return;
  facts.entity('client_script', call.path, call.owner, { doctype });
  facts.entry(call.owner, 'client_handler');
}

function readPatches(facts: Facts, resolver: DottedPathResolver, root: string): void {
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
}

function readSchemas(facts: Facts, resolver: DottedPathResolver, root: string): void {
  for (const file of facts.files('*doctype/*/*.json')) {
    try {
      const schema = JSON.parse(readFileSync(join(root, file.path), 'utf8'));
      if (schema.doctype !== 'DocType') continue;
      const node = facts.entity('doctype', schema.name, resolver.controllerFor(file.path, schema.name), {
        ...schema,
        path: file.path,
        summary: schema.description ?? '',
      });
      for (const field of schema.fields ?? []) linkField(facts, node, schema.name, field);
    } catch (error) {
      facts.notes.push(`${file.path}: ${(error as Error).message}`);
    }
  }
}

/** A field that points at another DocType, by name or by the value of another field. */
function linkField(facts: Facts, node: string, doctype: string, field: any): void {
  if (['Link', 'Table', 'Table MultiSelect'].includes(field.fieldtype) && typeof field.options === 'string')
    facts.edge(node, facts.entity('doctype', field.options), 'links', 1, {
      field: field.fieldname,
      fieldtype: field.fieldtype,
      description: field.description ?? '',
    });
  if (field.fieldtype === 'Dynamic Link')
    facts.edge(node, facts.entity('dynamic_link', `${doctype}.${field.fieldname}`), 'links', 0.5, {
      field: field.fieldname,
      depends_on: field.options,
      condition: 'target is stored in a document field',
    });
}
