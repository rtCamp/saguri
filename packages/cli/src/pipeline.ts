import { mkdirSync, writeFileSync, renameSync, existsSync, readFileSync } from 'node:fs';
import { join, matchesGlob } from 'node:path';
import { GraphDb, publishCanonical, migrateExportReceipts } from '@saguri/core';
import { buildRegistry } from '@saguri/registry/packs';
import { index } from '@saguri/indexer';
import { acquireIndexLock } from '../../indexer/src/lock.ts';
import { resolve } from '@saguri/resolve';
import { status, confidenceSplit, unresolvedBreakdown, reindexSearch } from '@saguri/query';
import { updateFlows, clusterGraph } from '@saguri/flow';
import { gitHead } from '../../indexer/src/git.ts';
import { ingestionStamp, unchangedIndex } from './preflight.ts';

export async function ingest(root:string,flags:ReadonlyMap<string,string|true>) {
  const release=acquireIndexLock(root);let db:GraphDb|null=null;
  const started=performance.now();const timings:Record<string,number>={};let at=started;
  const phase=(name:string)=>{const now=performance.now();timings[name]=(now-at)/1000;at=now;};
  try{
    const registry=buildRegistry();const stamp=ingestionStamp(registry);
    if(!flags.get('full')&&!flags.get('clusters-only')&&!flags.get('no-resolve')&&!flags.get('no-passes')&&existsSync(join(root,'.saguri','graph.sqlite'))){
      db=GraphDb.open({root,local:true,readonly:true});
      const report=unchangedIndex(db,registry,stamp,!flags.get('no-clusters'),flags.get('canonical')===true);phase('preflight');
      if(report){
        const snapshot=writeStatus(db,root,registry);phase('status');db.close();db=null;
        return {...report,status:'ok',resolution:null,unresolved:snapshot.unresolved,passes:[],flows:null,clusters:null,searchIndexed:0,timings,verification:snapshot.verification,seconds:(performance.now()-started)/1000};
      }
      db.close();db=null;
    }
    db=GraphDb.open({root,local:true});
    const pipelineChanged=db.getMeta('ingest_complete')!==stamp.pipeline;
    for(const kind of registry.edgeKinds()){if(kind.control)db.db.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)',[kind.id,kind.weight]);}
    if(flags.get('clusters-only')){
      const clusters=clusterGraph(db);const stamp=db.getMeta('stamp');phase('clusters');writeStatus(db,root,registry,false);migrateExportReceipts(db);
      if(flags.get('canonical')){db.setMeta('storage_format','canonical');publishCanonical(db);}else{db.setMeta('storage_format','mutable');db.close();}db=null;
      return {status:'ok',mode:'clusters-only',stamp,clusters,timings,seconds:(performance.now()-started)/1000};
    }
    db.setMeta('ingest_complete','');db.setMeta('storage_format','mutable');
    const executionEdges="SELECT src,dst,type,confidence,COALESCE(json_extract(meta,'$.priority'),10) priority FROM edges WHERE confidence>=0.5 AND (type IN('calls','constructs') OR type IN(SELECT kind FROM control_kinds))";
    db.db.exec(`CREATE TEMP TABLE _previous_execution AS ${executionEdges}`);
    const report=await index({root,db,registry,extractionStamp:stamp.extraction,full:flags.get('full')===true,parallel:flags.get('no-parallel')===true?false:flags.has('workers')?Number(flags.get('workers')):true});phase('discover_parse_write');
    const changed=report.changedPaths.length>0;
    const needsResolve=changed || report.extractorsChanged || pipelineChanged || db.getMeta('resolved_at')===null;
    const scoped=report.unchanged>0&&!report.extractorsChanged&&!pipelineChanged&&!flags.get('full')&&report.auxiliary===0;
    const resolution=!flags.get('no-resolve') && needsResolve?resolve({db,interop:registry.languageInterop(),globals:registry.runtimeGlobals(),builtins:registry.languageVocabulary(),moduleMap:await registry.moduleMap(root),...(scoped?{files:report.changedPaths,...(report.resolutionChanges?{changes:report.resolutionChanges}:{})}:{})}):null;phase('resolve');
    const passes:{id:string;[key:string]:unknown}[]=[];
    if(!flags.get('no-passes')&&(needsResolve||report.auxiliary>0)){
      // Framework edges are derived; reset them before replay to prevent stale facts or inflated weights.
      const active=registry.packs().map((pack)=>({pack,passes:(pack.passes??[]).filter((pass)=>!pass.inputs||pipelineChanged||report.extractorsChanged||report.unchanged===0||report.changedPaths.some((path)=>pass.inputs!.some((pattern)=>matchesGlob(path,pattern))))})).filter((item)=>item.passes.length);
      await db.transactionAsync(async()=>{
      db!.db.exec('DELETE FROM entry_points');for(const {pack} of active){for(const kind of pack.edgeKinds??[])db!.db.run('DELETE FROM edges WHERE type=?',[kind.id]);if(pack.vocabulary)db!.db.run('DELETE FROM entities WHERE framework=?',[pack.vocabulary.framework]);}
      for(const {pack,passes:activePasses} of active)for(const pass of activePasses){const result=await (pass.run as (context:unknown)=>any)({db,root});passes.push({id:pass.id,...result});phase(pass.id);}
      db!.db.exec("INSERT OR IGNORE INTO entry_points SELECT e.dst,'listener' FROM edges e WHERE e.type IN(SELECT kind FROM edge_roles WHERE role='dispatches') AND e.confidence>=0.5 AND EXISTS(SELECT 1 FROM symbols s WHERE s.id=e.dst)");
      db!.db.exec("INSERT OR IGNORE INTO entry_points SELECT s.id,'exported' FROM symbols s WHERE json_extract(s.meta,'$.exported')=1 AND s.kind IN('function','method')");
      });
    }
    const executionChanges=(db.db.prepare(`SELECT src FROM (SELECT * FROM _previous_execution EXCEPT ${executionEdges}) UNION SELECT src FROM (${executionEdges} EXCEPT SELECT * FROM _previous_execution)`).all() as {src:string}[]).map((row)=>row.src);
    db.db.exec('DROP TABLE _previous_execution');
    const flows=needsResolve?updateFlows(db,scoped?[]:undefined,scoped?executionChanges:undefined):null;phase('flows');
    let clusters=null;
    if(!flags.get('no-clusters') && (needsResolve||db.getMeta('clusters_stale')==='true')){clusters=clusterGraph(db);phase('clusters');}
    const searchIndexed=needsResolve?reindexSearch(db,scoped?report.changedPaths:undefined,report.removedSymbols):0;phase('fts');
    if(!needsResolve)db.setMeta('resolved_at',db.getMeta('indexed_at')??'0');
    const snapshot=writeStatus(db,root,registry);
    if(!flags.get('no-resolve')&&!flags.get('no-passes')&&!report.failed.length&&!report.truncated)db.setMeta('ingest_complete',stamp.pipeline);
    migrateExportReceipts(db);
    if(flags.get('canonical')){db.setMeta('storage_format','canonical');publishCanonical(db);phase('canonical');}else{db.close();phase('publish');}db=null;
    const {resolutionChanges:_changes,removedSymbols:_removed,...publicReport}=report;
    const publicResolution=resolution?(({paths:_paths,...summary})=>summary)(resolution):null;
    return {...publicReport,status:report.failed.length?'partial':'ok',resolution:publicResolution,unresolved:snapshot.unresolved,passes,flows,clusters,searchIndexed,timings,verification:snapshot.verification,seconds:(performance.now()-started)/1000};
  }finally{db?.close();release();}
}
function writeStatus(db:GraphDb,root:string,registry:ReturnType<typeof buildRegistry>,indexed=true) {
  const previous=join(root,'.saguri','status.json');
  const indexedHead=indexed?gitHead(root):existsSync(previous)?JSON.parse(readFileSync(previous,'utf8')).indexed_head??null:null;
  const snapshot={...status(db),indexed_head:indexedHead,checked_at:Date.now(),references:confidenceSplit(db),unresolved:unresolvedBreakdown(db,registry.vocabularyByLanguage()),stamp:db.getMeta('stamp'),clusters_stale:db.getMeta('clusters_stale')==='true',flows_truncated:db.getMeta('flows_truncated')==='true',verification:JSON.parse(db.getMeta('verification')??'{}'),freshness:'snapshot at last index; use --verify to inspect disk changes'};
  const directory=join(root,'.saguri');mkdirSync(directory,{recursive:true});const path=join(directory,'status.json');writeFileSync(`${path}.tmp`,JSON.stringify(snapshot));renameSync(`${path}.tmp`,path);return snapshot;
}
