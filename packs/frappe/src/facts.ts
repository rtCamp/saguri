import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GraphDb } from '@saguri/core';
import { Facts, literal, type Call, type Literal } from '../../support/src/facts.ts';
import { DottedPathResolver } from './hooks.ts';

export function runFrappeFacts(db: GraphDb, root: string) {
  const facts = new Facts(db,'frappe'); const resolver=new DottedPathResolver(db);
  const calls = facts.calls(['enqueue','enqueue_doc','useCall','createResource','createListResource','call','xcall','get_doc','get_all','get_list','get_value','set_value','get_single_value','exists','delete_doc','new_doc','on','DocType','from_','into','update','save','submit','insert','cancel','delete']);
  const documents=new Map<string,string>();
  const eventTargets=db.db.prepare("SELECT id,name FROM entities WHERE framework='frappe' AND kind='doc_event' ORDER BY name").all() as {id:string;name:string}[];
  for(const call of calls) {
    const receiver=call.receiver ?? '';
    if(['call','xcall'].includes(call.name) && ['frappe','frm'].includes(receiver)) {
      let method=literal(call.args[0]);
      const properties=call.args[0]?.value;
      if(call.args[0]?.kind==='object')method=literal(properties?.method);
      if(!method && typeof properties==='string')method=properties.match(/\bmethod\s*:\s*['"]([^'"]+)['"]/)?.[1]??null;
      if(method){const target=resolver.resolve(method);if(target && target.confidence>=0.5)facts.edge(call.owner,target.id,'calls_method',target.confidence,{path:call.path,line:call.line});else facts.notes.push(`${call.path}:${call.line}: ${method} unresolved`);}
    }
    // frappe.enqueue( 'app.module.fn' | fn, ... ): the job runs that function later.
    if(receiver==='frappe' && call.name==='enqueue') {
      const target=jobTarget(argument(call,0,'method'),call,facts,resolver,root);
      if(target&&target.confidence>=0.5)facts.edge(call.owner,target.id,'calls_method',target.confidence,{path:call.path,line:call.line,enqueued:true});
    }
    // frappe.enqueue_doc( 'Task', name, 'close' ): a method of the DocType's controller.
    if(receiver==='frappe' && call.name==='enqueue_doc') {
      const target=db.db.prepare("SELECT m.id FROM entities en JOIN symbols c ON c.id=en.defined_by JOIN symbols m ON m.file_id=c.file_id AND m.qname=c.qname||'.'||? WHERE en.framework='frappe' AND en.kind='doctype' AND en.name=?").get(literal(argument(call,2,'method')),literal(argument(call,0,'doctype'))) as {id:string}|undefined;
      if(target)facts.edge(call.owner,target.id,'calls_method',0.9,{path:call.path,line:call.line,enqueued:true});
    }
    // frappe-ui on the frontend: call( 'app.module.fn' | CONSTANT, ... ) and
    // useCall / createResource / createListResource( { url } ).
    if(FRONTEND.test(call.path) && receiver==='' && (call.name==='call' || RESOURCES.includes(call.name))) {
      const arg=call.args[0];
      const written=call.name==='call'
        ? literal(arg) ?? (arg?.kind==='expr'&&/^[A-Za-z_$][\w$]*$/.test(String(arg.value))?constantString(root,call.path,String(arg.value)):null)
        : (()=>{const url=(arg?.kind==='object'?(arg.value as Record<string,Literal>)?.url:undefined);return literal(url) ?? (url?.kind==='expr'&&/^[A-Za-z_$][\w$]*$/.test(String(url.value))?constantString(root,call.path,String(url.value)):null);})();
      const target=written?serverMethod(written,resolver,db):null;
      if(target&&target.confidence>=0.5)facts.edge(call.owner,target.id,'calls_method',target.confidence,{path:call.path,line:call.line});
    }
    if(receiver === 'frappe.qb' && call.name === 'DocType') {
      const doctype = literal(call.args[0]);
      if (doctype) { facts.entity('doctype',doctype); if(typeof call.meta.assigns==='string')documents.set(`${call.path}:${call.owner}:${call.meta.assigns}`,doctype); }
      else facts.notes.push(`${call.path}:${call.line}: dynamic query DocType unresolved`);
    }
    if(receiver === 'frappe.qb' && ['from_','into','update'].includes(call.name)) {
      const argument = call.args[0];
      const name = literal(argument) ?? (argument?.kind === 'expr' ? documents.get(`${call.path}:${call.owner}:${argument.value}`) ?? String(argument.value).match(/^frappe\.qb\.DocType\((['"])([^'"]+)\1\)$/)?.[2] ?? null : null);
      if(name)facts.edge(call.owner,facts.entity('doctype',name),call.name==='from_'?'reads':'writes',1,{path:call.path,line:call.line});
      else facts.notes.push(`${call.path}:${call.line}: query DocType unresolved`);
    }
    if(['frappe','frappe.db'].includes(receiver)&&['get_doc','get_all','get_list','get_value','set_value','get_single_value','exists','delete_doc','new_doc'].includes(call.name)){
      const doctype=literal(call.args[0]);if(doctype){const node=facts.entity('doctype',doctype);const writes=['set_value','delete_doc','new_doc','into'].includes(call.name);facts.edge(call.owner,node,writes?'writes':'reads',1,{path:call.path,line:call.line});
        if(['get_doc','new_doc'].includes(call.name)&&typeof call.meta.assigns==='string')documents.set(`${call.path}:${call.owner}:${call.meta.assigns}`,doctype);
      }
    }
    const doctype=documents.get(`${call.path}:${call.owner}:${receiver}`);
    const events=({save:['before_validate','validate','before_save','on_update'],insert:['before_insert','before_validate','validate','before_save','after_insert','on_update'],submit:['before_validate','validate','before_submit','on_update','on_submit'],cancel:['before_cancel','on_cancel'],delete:['on_trash','after_delete']} as Record<string,string[]>)[call.name];
    if(doctype&&events)for(const entity of eventTargets){const [target,event]=entity.name.split(':');if((target===doctype||target==='*')&&events.includes(event!))facts.edge(call.owner,entity.id,'doc_event',target==='*'?0.6:0.8,{condition:'document operation succeeds; hooks depend on installed apps',path:call.path,line:call.line});}
    if(receiver==='frappe.ui.form' && call.name==='on'){const name=literal(call.args[0]);if(name){facts.entity('client_script',call.path,call.owner,{doctype:name});facts.entry(call.owner,'client_handler');}}
  }
  for(const file of facts.files('*patches.txt')){
    const lines=readFileSync(join(root,file.path),'utf8').split('\n');let phase='pre_model_sync';
    for(const line of lines){const value=line.replace(/#.*/,'').trim();if(!value)continue;if(value.startsWith('[')){phase=value.slice(1,-1);continue;}const target=resolver.resolve(`${value}.execute`);const node=facts.entity('patch',value,target?.id??null,{phase,path:file.path});if(target&&target.confidence>=0.5){facts.edge(node,target.id,'dispatches',target.confidence);facts.entry(target.id,'patch');}}
  }
  for(const file of facts.files('*doctype/*/*.json')){
    try{const schema=JSON.parse(readFileSync(join(root,file.path),'utf8'));if(schema.doctype!=='DocType')continue;const node=facts.entity('doctype',schema.name,resolver.controllerFor(file.path,schema.name),{...schema,path:file.path,summary:schema.description??''});for(const field of schema.fields??[]){if(['Link','Table','Table MultiSelect'].includes(field.fieldtype)&&typeof field.options==='string')facts.edge(node,facts.entity('doctype',field.options),'links',1,{field:field.fieldname,fieldtype:field.fieldtype,description:field.description??''});if(field.fieldtype==='Dynamic Link')facts.edge(node,facts.entity('dynamic_link',`${schema.name}.${field.fieldname}`),'links',0.5,{field:field.fieldname,depends_on:field.options,condition:'target is stored in a document field'});}}catch(error){facts.notes.push(`${file.path}: ${(error as Error).message}`);}
  }
  return {entities:facts.entities,edges:facts.edges,notes:facts.notes};
}

const FRONTEND = /\.(?:js|jsx|ts|tsx|vue)$/;
const RESOURCES = ['useCall', 'createResource', 'createListResource'];

/**
 * The server method a frontend request names: `app.module.fn`, or a URL
 * `/api/method/app.module.fn` or `/api/v2/method/DocType/method` (a method on
 * that DocType's controller, whose class is the DocType name without spaces).
 */
function serverMethod(written: string, resolver: DottedPathResolver, db: GraphDb): { id: string; confidence: number } | null {
  const path = written.replace(/^\/?api\/(?:v2\/)?method\//, '');
  const slash = path.lastIndexOf('/');
  if (slash > 0) {
    const klass = path.slice(0, slash).replace(/\s+/g, '');
    const row = db.db.prepare("SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.qname = ? AND f.lang = 'python' LIMIT 2").all(`${klass}.${path.slice(slash + 1)}`) as { id: string }[];
    return row.length === 1 ? { id: row[0]!.id, confidence: 0.9 } : null;
  }
  return /^[A-Za-z_][\w.]*\.[A-Za-z_]\w*$/.test(path) ? resolver.resolve(path) : null;
}

/** A Python argument by keyword, `method="app.fn"`, or by position. */
function argument(call: Call, index: number, keyword: string): Literal | undefined {
  const written = call.args.map((arg) => new RegExp(`^${keyword}\\s*=\\s*(.*)$`, 's').exec(String(arg.value))?.[1]).find(Boolean);
  if (!written) return call.args[index];
  const quoted = /^("""|'''|"|')(.*)\1$/s.exec(written);
  return quoted ? { kind: 'string', value: quoted[2] } : { kind: 'expr', value: written };
}

/** The function a job names: a dotted path or a constant holding one, `self.method`, or a function here or in an imported module. */
function jobTarget(job: Literal | undefined, call: Call, facts: Facts, resolver: DottedPathResolver, root: string): { id: string; confidence: number } | null {
  if (!job) return null;
  const dotted = literal(job);
  if (dotted) return resolver.resolve(dotted);
  const name = String(job.value);
  if (!/^[A-Za-z_][\w.]*$/.test(name)) return null;
  const [head, ...rest] = name.split('.') as [string, ...string[]];
  const owner = facts.db.db.prepare('SELECT qname, signature FROM symbols WHERE id = ?').get(call.owner) as { qname: string; signature: string | null };
  // A parameter hides whatever else has its name.
  if (head !== 'self' && new RegExp(`[(,]\\s*\\**${head}\\b`).test(owner.signature ?? '')) return null;
  const from = facts.db.db.prepare("SELECT b.source_module AS module, b.target_qname AS name FROM bindings b JOIN scopes sc ON sc.id = b.scope_id JOIN files f ON f.id = sc.file_id WHERE f.path = ? AND b.local_name = ? AND b.kind = 'import'").get(call.path, head) as { module: string; name: string } | undefined;
  if (from) {
    // `from .jobs import close`: each dot is one folder up from this file.
    from.module = from.module.replace(/^\.+/, (dots) => call.path.split('/').slice(0, -dots.length).join('.') + '.').replace(/\.$/, '');
    const target = resolver.resolve([from.module, from.name, ...rest].join('.'));
    if (target && target.confidence >= 0.8) return target;
  }
  const declared = from ? facts.files(`*${from.module.replaceAll('.', '/')}.py`)[0]?.path : call.path;
  const held = declared ? moduleString(root, declared, from?.name ?? head) : null;
  if (held) return resolver.resolve(held);
  if (from) return null;
  const here = facts.db.db.prepare("SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.qname = ? AND s.kind IN ('function', 'method')").get(call.path, name.replace(/^self(?=\.)/, owner.qname.split('.')[0]!)) as { id: string } | undefined;
  return here ? { id: here.id, confidence: 0.9 } : null;
}

/** A string constant written at the top level of a Python file, not one inside a function. */
function moduleString(root: string, path: string, name: string): string | null {
  let source: string;
  try { source = readFileSync(join(root, path), 'utf8'); } catch { return null; }
  return new RegExp(`^${name}\\s*=\\s*(['"])([^'"]+)\\1`, 'm').exec(source)?.[2] ?? null;
}

/** A module-level `const NAME = 'value'` string in the same frontend file. */
function constantString(root: string, path: string, name: string): string | null {
  let source: string;
  try { source = readFileSync(join(root, path), 'utf8'); } catch { return null; }
  const match = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\s*=\\s*(['"\`])([^'"\`$]+)\\1`).exec(source);
  return match ? match[2]! : null;
}
