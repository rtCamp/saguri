import { readFileSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { Facts, literal } from '../../support/src/facts.ts';

export function runFrontendFacts(facts: Facts, root: string): void {
  const db=facts.db;
  const imports=db.db.prepare("SELECT f.path,b.local_name,b.target_qname source_name,b.source_module FROM bindings b JOIN scopes sc ON sc.id=b.scope_id JOIN files f ON f.id=sc.file_id WHERE b.source_module IN ('@wordpress/data','@wordpress/interactivity') ORDER BY f.path,b.local_name").all() as {path:string;local_name:string;source_name:string;source_module:string}[];
  const imported=new Map(imports.map((item)=>[`${item.path}:${item.local_name}`,item]));
  const names=['registerStore','createReduxStore','select','dispatch','useSelect','useDispatch','store',...imports.map((item)=>item.local_name)];
  for(const call of facts.calls([...new Set(names)])) {
    const binding=imported.get(`${call.path}:${call.name}`);
    const name=binding?.source_name??call.name;
    const interactive=binding?.source_module==='@wordpress/interactivity'&&name==='store';
    if(!interactive&&call.receiver!=='wp.data'&&binding?.source_module!=='@wordpress/data')continue;
    const store=literal(call.args[0]);
    if(!store){facts.notes.push(`${call.path}:${call.line}: dynamic store unresolved`);continue;}
    const registers=['registerStore','createReduxStore','store'].includes(name);
    facts.edge(call.owner,facts.entity(interactive?'interactive_store':'data_store',store,registers?call.owner:null),registers?'registers':name.toLowerCase().includes('dispatch')?'writes':'reads',0.8,{path:call.path,line:call.line,partial:true});
  }
  for(const file of facts.files('*')) {
    if(!/\.(?:php|html|htm)$/.test(file.path))continue;
    const source=readFileSync(join(root,file.path),'utf8');
    if(!source.includes('data-wp-'))continue;
    for(const tag of source.matchAll(/<[A-Za-z][^>]*>/g)) {
      const attributes=[...tag[0].matchAll(/\b(data-wp-[\w:-]+)\s*=\s*(["'])(.*?)\2/g)];
      const namespace=attributes.find((item)=>item[1]==='data-wp-interactive')?.[3];
      const store=namespace?facts.entity('interactive_store',namespace):null;
      for(const attribute of attributes) {
        const line=source.slice(0,tag.index).split('\n').length;
        const directive=facts.entity('interactive_directive',`${file.path}:${line}:${attribute[1]}:${attribute[3]}`,null,{path:file.path,line,attribute:attribute[1],expression:attribute[3],partial:true});
        if(store)facts.edge(directive,store,'depends_on',0.8,{partial:true});
      }
    }
  }
}

export function runAssetAliases(facts: Facts, root: string): void {
  const db=facts.db;
  const files=new Set(facts.files('*').map((file)=>file.path));
  const sourceFor=(output:string):string|null=>{
    const source=output.replace(/(^|\/)build\//,'$1src/');
    if(source===output)return null;
    const stem=source.replace(/\.(?:js|css|php)$/,'');
    return [source,`${stem}.ts`,`${stem}.tsx`,`${stem}.js`,`${stem}.scss`,`${stem}.css`,`${stem}.php`].find((path)=>files.has(path))??null;
  };
  const alias=(output:string,source:string,meta:unknown)=>db.db.run('INSERT INTO aliases VALUES(?,?,?,?) ON CONFLICT(alias,kind) DO UPDATE SET target=excluded.target,meta=excluded.meta',[output,source,'wordpress:build',JSON.stringify(meta)]);
  for(const file of facts.files('*.asset.php')) {
    const output=file.path.replace(/\.asset\.php$/,'.js');
    const source=sourceFor(output);
    if(!source){facts.notes.push(`${file.path}: source alias unresolved`);continue;}
    const text=readFileSync(join(root,file.path),'utf8');
    const dependencies=text.match(/['"]dependencies['"]\s*=>\s*(?:array\s*\(|\[)([\s\S]*?)(?:\)|\])/i)?.[1];
    const handles=[...(dependencies??'').matchAll(/['"](wp-[\w-]+)['"]/g)].map((match)=>match[1]!);
    alias(output,source,{asset:file.path,dependencies:handles,convention:'wp-scripts'});
    alias(file.path,source,{output});
  }
  for(const file of facts.files('*block.json')) {
    let data:any;try{data=JSON.parse(readFileSync(join(root,file.path),'utf8'));}catch{continue;}
    const block=facts.entity('block',String(data.name??file.path),null,{...data,path:file.path});
    for(const key of ['render','editorScript','script','viewScript','viewScriptModule','style','viewStyle'])for(const value of [data[key]].flat()) {
      if(typeof value!=='string'||!value.startsWith('file:'))continue;
      const output=posix.normalize(posix.join(dirname(file.path),value.slice(5)));
      const source=sourceFor(output)??(files.has(output)?output:null);
      if(!source){facts.notes.push(`${file.path}: ${value} source unresolved`);continue;}
      alias(output,source,{block:data.name,field:key});
      db.db.run('UPDATE entities SET meta=json_set(meta,?,?) WHERE id=?',[`$.source_${key}`,source,block]);
    }
  }
}
