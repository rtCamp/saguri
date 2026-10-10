import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { definePack } from '@saguri/registry';
import type { GraphDb } from '@saguri/core';
import { Facts } from '../../support/src/facts.ts';
const require=createRequire(import.meta.url);
let yaml:typeof import('yaml')|undefined;
const parseYaml=(source:string)=>(yaml??=require('yaml') as typeof import('yaml')).parse(source);

export function runConfigPass(db: GraphDb, root: string) {
  const facts = new Facts(db,'config');
  const files = db.db.prepare("SELECT path FROM files WHERE lang IS NULL ORDER BY path").all() as {path:string}[];
  for(const {path} of files){
    if(!/(?:package|composer)(?:-lock)?\.json$|\.github\/.*\.ya?ml$|(?:phpunit[^/]*\.xml|\.wp-env\.json)$/.test(path))continue;
    try{
      const source=readFileSync(join(root,path),'utf8');
      const data=path.endsWith('.json')?JSON.parse(source):/\.ya?ml$/.test(path)?parseYaml(source):{xml:source};
      const node=facts.entity('manifest',path,null,{path,data});
      const dependencies={...data.require,...data['require-dev'],...data.dependencies,...data.devDependencies};
      for(const [name,version] of Object.entries(dependencies))facts.edge(node,facts.entity('package',`${name}@${String(version)}`),'depends_on');
      for(const entry of data.packages??[])if(entry.name && entry.version)facts.edge(node,facts.entity('package',`${entry.name}@${entry.version}`),'depends_on');
      for(const [name,entry] of Object.entries(data.packages??{})){if(Array.isArray(data.packages))break;const item=entry as any;if(item.version && name)facts.edge(node,facts.entity('package',`${item.name??name.replace(/^node_modules\//,'')}@${item.version}`),'depends_on');}
      for(const [job,entry] of Object.entries(data.jobs??{}))for(const step of (entry as any).steps??[])if(step.uses)facts.edge(facts.entity('ci_job',`${path}:${job}`),facts.entity('package',step.uses),'depends_on');
    }catch(error){facts.notes.push(`${path}: ${(error as Error).message}`);}
  }
  return {entities:facts.entities,edges:facts.edges,notes:facts.notes};
}
export default definePack({id:'config',name:'Config',description:'Manifests, dependencies and CI configuration.',fileReaders:[{id:'config:files',match:['**/package.json','**/package-lock.json','**/composer.json','**/composer.lock','**/.github/workflows/*.yml','**/.github/workflows/*.yaml','**/.github/dependabot.yml','**/phpunit*.xml','**/.wp-env.json']}],passes:[{id:'config:facts',inputs:['**/package.json','**/package-lock.json','**/composer.json','**/composer.lock','**/.github/**/*.yml','**/.github/**/*.yaml','**/phpunit*.xml','**/.wp-env.json'],run:((context:{db:GraphDb;root:string})=>runConfigPass(context.db,context.root)) as never}],vocabulary:{framework:'config',label:'Config',entityKinds:['package','manifest','ci_job']},edgeKinds:[{id:'config:depends_on',label:'depends on',weight:5,control:false,color:'#64748b',description:'Declared package dependency.'}]});
