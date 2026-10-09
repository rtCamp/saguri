import { mkdirSync, writeFileSync, renameSync, existsSync, readFileSync } from 'node:fs';
import { join, matchesGlob } from 'node:path';
import { GraphDb, publishCanonical } from '@saguri/core';
import { buildRegistry } from '@saguri/registry/packs';
import { index } from '@saguri/indexer';
import { acquireIndexLock } from '../../indexer/src/lock.ts';
import { resolve } from '@saguri/resolve';
import { status, confidenceSplit, unresolvedBreakdown, reindexSearch } from '@saguri/query';
import { updateFlows, clusterGraph } from '@saguri/flow';
import { gitHead } from '../../indexer/src/git.ts';

export async function ingest(root:string,flags:ReadonlyMap<string,string|true>) {
  const release=acquireIndexLock(root);let db:GraphDb|null=null;
  const started=performance.now();const timings:Record<string,number>={};let at=started;
  const phase=(name:string)=>{const now=performance.now();timings[name]=(now-at)/1000;at=now;};
  try{
    db=GraphDb.open({root,local:true});const registry=buildRegistry();
    for(const kind of registry.edgeKinds()){if(kind.control)db.db.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)',[kind.id,kind.weight]);}
    if(flags.get('clusters-only')){
      const clusters=clusterGraph(db);const stamp=db.getMeta('stamp');phase('clusters');writeStatus(db,root,registry,false);publishCanonical(db);db=null;
      return {status:'ok',mode:'clusters-only',stamp,clusters,timings,seconds:(performance.now()-started)/1000};
    }
    const report=await index({root,db,registry,full:flags.get('full')===true,parallel:flags.get('no-parallel')===true?false:flags.has('workers')?Number(flags.get('workers')):true});phase('discover_parse_write');
    const changed=report.changedPaths.length>0;
    const needsResolve=changed || report.extractorsChanged || db.getMeta('resolved_at')===null;
    const resolution=!flags.get('no-resolve') && needsResolve?resolve({db,interop:registry.languageInterop(),globals:registry.runtimeGlobals(),builtins:registry.languageVocabulary(),moduleMap:await registry.moduleMap(root),...(report.unchanged>0&&!report.extractorsChanged&&report.removed===0&&!flags.get('full')?{files:report.changedPaths}:{})}):null;phase('resolve');
    const passes=[];
    if(!flags.get('no-passes')&&(needsResolve||report.auxiliary>0)){
      // Framework edges are derived; reset them before replay to prevent stale facts or inflated weights.
      const active=registry.packs().map((pack)=>({pack,passes:(pack.passes??[]).filter((pass)=>!pass.inputs||report.extractorsChanged||report.unchanged===0||report.changedPaths.some((path)=>pass.inputs!.some((pattern)=>matchesGlob(path,pattern))))})).filter((item)=>item.passes.length);
      db.transaction(()=>{db!.db.exec('DELETE FROM entry_points');for(const {pack} of active){for(const kind of pack.edgeKinds??[])db!.db.run('DELETE FROM edges WHERE type=?',[kind.id]);if(pack.vocabulary)db!.db.run('DELETE FROM entities WHERE framework=?',[pack.vocabulary.framework]);}});
      for(const {pack,passes:activePasses} of active)for(const pass of activePasses){const result=await (pass.run as (context:unknown)=>any)({db,root});passes.push({id:pass.id,...result});phase(pass.id);}
      db.db.exec("INSERT OR IGNORE INTO entry_points SELECT e.dst,'listener' FROM edges e WHERE e.type IN(SELECT kind FROM edge_roles WHERE role='dispatches') AND e.confidence>=0.5 AND EXISTS(SELECT 1 FROM symbols s WHERE s.id=e.dst)");
      db.db.exec("INSERT OR IGNORE INTO entry_points SELECT s.id,'exported' FROM symbols s WHERE json_extract(s.meta,'$.exported')=1 AND s.kind IN('function','method')");
    }
    const flows=needsResolve?updateFlows(db,report.extractorsChanged||report.unchanged===0||report.removed>0?undefined:report.changedPaths):null;phase('flows');
    let clusters=null;
    if(!flags.get('no-clusters') && (needsResolve||db.getMeta('clusters_stale')==='true')){clusters=clusterGraph(db);phase('clusters');}
    const searchIndexed=needsResolve?reindexSearch(db):0;phase('fts');
    if(!needsResolve)db.setMeta('resolved_at',db.getMeta('indexed_at')??'0');
    const unresolved=unresolvedBreakdown(db,registry.vocabularyByLanguage());
    const snapshot=writeStatus(db,root,registry);
    publishCanonical(db);db=null;phase('canonical');
    return {...report,status:report.failed.length?'partial':'ok',resolution,unresolved,passes,flows,clusters,searchIndexed,timings,verification:snapshot.verification,seconds:(performance.now()-started)/1000};
  }finally{db?.close();release();}
}
function writeStatus(db:GraphDb,root:string,registry:ReturnType<typeof buildRegistry>,indexed=true) {
  const previous=join(root,'.saguri','status.json');
  const indexedHead=indexed?gitHead(root):existsSync(previous)?JSON.parse(readFileSync(previous,'utf8')).indexed_head??null:null;
  const snapshot={...status(db),indexed_head:indexedHead,references:confidenceSplit(db),unresolved:unresolvedBreakdown(db,registry.vocabularyByLanguage()),stamp:db.getMeta('stamp'),clusters_stale:db.getMeta('clusters_stale')==='true',flows_truncated:db.getMeta('flows_truncated')==='true',verification:JSON.parse(db.getMeta('verification')??'{}'),freshness:'snapshot at last index; use --verify to inspect disk changes'};
  const directory=join(root,'.saguri');mkdirSync(directory,{recursive:true});const path=join(directory,'status.json');writeFileSync(`${path}.tmp`,JSON.stringify(snapshot));renameSync(`${path}.tmp`,path);return snapshot;
}
