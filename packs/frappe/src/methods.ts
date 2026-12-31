import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GraphDb } from '@saguri/core';
import { literal, type Call, type Facts, type Literal } from '../../support/src/facts.ts';
import { scriptString } from '../../support/src/script-strings.ts';
import type { DottedPathResolver } from './dotted-path.ts';

/** A Python argument by keyword, `method="app.fn"`, or by position. */
export function argument(call: Call, index: number, keyword: string): Literal | undefined {
  const written = call.args
    .map((arg) => new RegExp(`^${keyword}\\s*=\\s*(.*)$`, 's').exec(String(arg.value))?.[1])
    .find(Boolean);
  if (!written) return call.args[index];
  const quoted = /^("""|'''|"|')(.*)\1$/s.exec(written);
  return quoted ? { kind: 'string', value: quoted[2] } : { kind: 'expr', value: written };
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

const siteOf = (call: Call) => ({ path: call.path, line: call.line });

/** Calls that make a server method run: from a form, from a frontend app, or as a background job. */
export const METHOD_CALLS = ['enqueue', 'enqueue_doc', ...REQUESTS, 'xcall'];

export function readMethodCall(call: Call, facts: Facts, resolver: DottedPathResolver): void {
  const receiver = call.receiver ?? '';
  if (['call', 'xcall'].includes(call.name) && ['frappe', 'frm'].includes(receiver))
    linkFormRequest(call, facts, resolver);
  if (receiver === 'frappe' && call.name === 'enqueue') linkJob(call, facts, resolver);
  if (receiver === 'frappe' && call.name === 'enqueue_doc') linkDocumentJob(call, facts);
  if (FRONTEND.test(call.path) && receiver === '' && REQUESTS.includes(call.name))
    linkFrontendRequest(call, facts, resolver);
}

/** `frappe.call( 'app.module.fn' )` or `frm.call( { method } )`. */
function linkFormRequest(call: Call, facts: Facts, resolver: DottedPathResolver): void {
  const arg = argument(call, 0, 'method');
  const written = arg?.kind === 'object' ? arg.value.method : arg;
  for (const method of methodNames(facts.db, written, call.scope)) {
    const target = replacement(facts.db, method) ?? resolver.resolve(method);
    if (target && target.confidence >= 0.5)
      facts.edge(call.owner, target.id, 'calls_method', target.confidence, siteOf(call));
    else facts.notes.push(`${call.path}:${call.line}: ${method} unresolved`);
  }
}

/** `frappe.enqueue( 'app.module.fn' | fn, ... )`: the job runs that function later. */
function linkJob(call: Call, facts: Facts, resolver: DottedPathResolver): void {
  const target = jobTarget(argument(call, 0, 'method'), call, facts, resolver);
  if (target && target.confidence >= 0.5)
    facts.edge(call.owner, target.id, 'calls_method', target.confidence, { ...siteOf(call), enqueued: true });
}

/** `frappe.enqueue_doc( 'Task', name, 'close' )`: a method of the DocType's controller. */
function linkDocumentJob(call: Call, facts: Facts): void {
  const target = facts.db.db
    .prepare(
      "SELECT m.id FROM entities en JOIN symbols c ON c.id=en.defined_by JOIN symbols m ON m.file_id=c.file_id AND m.qname=c.qname||'.'||? WHERE en.framework='frappe' AND en.kind='doctype' AND en.name=?",
    )
    .get(literal(argument(call, 2, 'method')), literal(argument(call, 0, 'doctype'))) as
    | { id: string }
    | undefined;
  if (target) facts.edge(call.owner, target.id, 'calls_method', 0.9, { ...siteOf(call), enqueued: true });
}

/**
 * frappe-ui and frappe-react-sdk on the frontend: `call( 'app.module.fn' )`,
 * `useFrappeGetCall( \`${API}.fn\` )` and `useCall` / `createResource( { url } )`.
 */
function linkFrontendRequest(call: Call, facts: Facts, resolver: DottedPathResolver): void {
  const arg = call.args[0];
  for (const written of methodNames(facts.db, arg?.kind === 'object' ? arg.value.url : arg, call.scope)) {
    const target = replacement(facts.db, written) ?? serverMethod(written, resolver, facts.db);
    if (target && target.confidence >= 0.5)
      facts.edge(call.owner, target.id, 'calls_method', target.confidence, siteOf(call));
  }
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

/** The function a job names: a dotted path or a constant holding one, `self.method`, or a function here or in an imported module. */
function jobTarget(
  job: Literal | undefined,
  call: Call,
  facts: Facts,
  resolver: DottedPathResolver,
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
  const from = importedAs(facts, call.path, head);
  if (from) {
    const target = resolver.resolve([from.module, from.name, ...rest].join('.'));
    if (target && target.confidence >= 0.8) return target;
  }
  const declared = from ? facts.files(`*${from.module.replaceAll('.', '/')}.py`)[0]?.path : call.path;
  const held = declared ? moduleString(facts.db.info.root, declared, from?.name ?? head) : null;
  if (held) return resolver.resolve(held);
  if (from) return null;
  const here = facts.db.db
    .prepare(
      "SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.qname = ? AND s.kind IN ('function', 'method')",
    )
    .get(call.path, name.replace(/^self(?=\.)/, owner.qname.split('.')[0]!)) as { id: string } | undefined;
  return here ? { id: here.id, confidence: 0.9 } : null;
}

/** The module and name a file imports under `local`. `from .jobs import close`: each dot is one folder up from the file. */
function importedAs(facts: Facts, path: string, local: string): { module: string; name: string } | null {
  const from = facts.db.db
    .prepare(
      "SELECT b.source_module AS module, b.target_qname AS name FROM bindings b JOIN scopes sc ON sc.id = b.scope_id JOIN files f ON f.id = sc.file_id WHERE f.path = ? AND b.local_name = ? AND b.kind = 'import'",
    )
    .get(path, local) as { module: string; name: string } | undefined;
  if (!from) return null;
  const module = from.module
    .replace(/^\.+/, (dots) => path.split('/').slice(0, -dots.length).join('.') + '.')
    .replace(/\.$/, '');
  return { module, name: from.name };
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
