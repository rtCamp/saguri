import { createHash } from 'node:crypto';
import Graph from 'graphology';
import louvain from 'graphology-communities-louvain';
import type { GraphDb } from '@saguri/core';
import { trace } from '@saguri/query';
import type { TraceCap, TraceDiagnostics } from '../../query/src/traversal.ts';

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const rows=<T>(db:GraphDb,sql:string)=>db.db.prepare(sql).all() as T[];
interface ClusterSymbol {qname:string;content_hash:string;}
interface Candidate {key:string;flows:string[];kind:string;members:string[];effects:string[];tags:string[];}
function fingerprint(symbols:ReadonlyMap<string,ClusterSymbol>,members:readonly string[]):string {
  return hash([...members].sort().map((id)=>`${id}:${symbols.get(id)?.content_hash??''}`).join('\n'));
}
export interface FlowCompleteness {
  flows:number;affected_entries:number;affected_flows:number;unknown_flows:number;complete:boolean;
  reasons:{cap:TraceCap;limit:number;affected_entries:number;affected_flows:number;omitted_expansions:number}[];
}
/** Completeness of current persisted flows, including reused analysis. */
export function flowCompleteness(db:GraphDb):FlowCompleteness {
  const flows=rows<{id:string;entry_id:string;diagnostics:string|null}>(db,'SELECT f.id,f.entry_id,d.diagnostics FROM flows f LEFT JOIN flow_diagnostics d ON d.flow_id=f.id ORDER BY f.id');
  const affected=new Set<string>(),entries=new Set<string>();let unknown=0;
  const caps=new Map<string,{cap:TraceCap;limit:number;entries:Set<string>;flows:Set<string>;omitted:number}>();
  for(const flow of flows){
    if(!flow.diagnostics){unknown++;continue;}
    const diagnostic=JSON.parse(flow.diagnostics) as TraceDiagnostics;
    for(const cap of diagnostic.reasons){
      affected.add(flow.id);entries.add(flow.entry_id);
      const key=`${cap}:${diagnostic.caps[cap]}`;
      const group=caps.get(key)??{cap,limit:diagnostic.caps[cap],entries:new Set<string>(),flows:new Set<string>(),omitted:0};
      group.entries.add(flow.entry_id);group.flows.add(flow.id);group.omitted+=diagnostic.omitted[cap];caps.set(key,group);
    }
  }
  const order=['depth','fanout','nodes'];
  const reasons=[...caps.values()].sort((a,b)=>order.indexOf(a.cap)-order.indexOf(b.cap)||a.limit-b.limit).map((group)=>({cap:group.cap,limit:group.limit,affected_entries:group.entries.size,affected_flows:group.flows.size,omitted_expansions:group.omitted}));
  return {flows:flows.length,affected_entries:entries.size,affected_flows:affected.size,unknown_flows:unknown,complete:affected.size===0&&unknown===0,reasons};
}
export function updateFlows(db:GraphDb, changedPaths?:readonly string[], changedNodes?:readonly string[]) {
  const changed=new Set<string>(changedNodes);
  if(!changedNodes)for(const path of changedPaths??[])for(const row of db.db.prepare('SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.path=?').all(path) as {id:string}[])changed.add(row.id);
  const entries=rows<{symbol_id:string;kind:string}>(db,'SELECT DISTINCT ep.symbol_id,ep.kind FROM entry_points ep JOIN symbols s ON s.id=ep.symbol_id ORDER BY ep.symbol_id,ep.kind');
  const active=new Set(entries.map((entry)=>hash(`${entry.kind}:${entry.symbol_id}`).slice(0,16)));
  const invalid=new Set(rows<{flow_id:string}>(db,'SELECT DISTINCT fs.flow_id FROM flow_steps fs LEFT JOIN symbols s ON s.id=fs.node_id LEFT JOIN entities e ON e.id=fs.node_id WHERE s.id IS NULL AND e.id IS NULL').map((row)=>row.flow_id));
  const touching=db.db.prepare('SELECT DISTINCT flow_id FROM flow_steps WHERE node_id=?');
  for(const id of changed)for(const flow of touching.all(id) as {flow_id:string}[])invalid.add(flow.flow_id);
  let recomputed=0;
  db.transaction(()=>{
    for(const flow of rows<{id:string}>(db,'SELECT id FROM flows ORDER BY id'))if(!active.has(flow.id))db.db.run('DELETE FROM flows WHERE id=?',[flow.id]);
    for(const entry of entries){
      const id=hash(`${entry.kind}:${entry.symbol_id}`).slice(0,16);
      const previous=db.db.prepare('SELECT f.id FROM flows f JOIN flow_diagnostics d ON d.flow_id=f.id WHERE f.id=?').get(id);
      if(previous && changedPaths && !changed.has(entry.symbol_id) && !invalid.has(id))continue;
      const result=trace(db,entry.symbol_id,{depth:8,fanout:1000,limit:5000});
      db.db.run('DELETE FROM flows WHERE id=?',[id]);
      db.db.run('INSERT INTO flows VALUES(?,?,?,?)',[id,entry.symbol_id,entry.kind,hash(JSON.stringify(result.items.map((node)=>[node.id,node.confidence,node.depth])))]);
      for(const node of result.items)db.db.run('INSERT INTO flow_steps VALUES(?,?,?,?)',[id,node.id,node.depth,node.confidence]);
      db.db.run('INSERT INTO flow_diagnostics VALUES(?,?)',[id,JSON.stringify(result.diagnostics)]);
      recomputed++;
    }
    const completeness=flowCompleteness(db);
    db.setMeta('flows_truncated',String(completeness.affected_flows>0));
    db.setMeta('flows_truncation',JSON.stringify(completeness));
  });
  return {entries:entries.length,recomputed,completeness:flowCompleteness(db),flows:rows<{count:number}>(db,'SELECT count(*) count FROM flows')[0]!.count};
}
function signature(db:GraphDb,flow:string):Map<string,number> {
  const signature=new Map<string,number>();
  for(const row of db.db.prepare("SELECT s.id FROM flow_steps fs JOIN symbols s ON s.id=fs.node_id JOIN files f ON f.id=s.file_id WHERE fs.flow_id=? AND f.provenance='first_party' ORDER BY s.id").all(flow) as {id:string}[])signature.set(`symbol:${row.id}`,1);
  for(const row of db.db.prepare("SELECT DISTINCT e.type,en.kind,en.name FROM flow_steps fs JOIN edges e ON e.src=fs.node_id JOIN entities en ON en.id=e.dst WHERE fs.flow_id=? AND e.confidence>=0.5 AND (e.type LIKE '%:writes' OR e.type LIKE '%:fires' OR e.type LIKE '%:calls_api') ORDER BY e.type,en.kind,en.name").all(flow) as {type:string;kind:string;name:string}[])signature.set(`effect:${row.type}:${row.kind}:${row.name}`,4);
  // The entry kind is deliberately not a token: it is shared by nearly every flow
  // of a type, so it only gates matches (see clusterGraph) and never adds similarity.
  return signature;
}
function jaccard(a:Map<string,number>,b:Map<string,number>):number {
  let intersection=0,union=0;for(const key of new Set([...a.keys(),...b.keys()])){intersection+=Math.min(a.get(key)??0,b.get(key)??0);union+=Math.max(a.get(key)??0,b.get(key)??0);}return union?intersection/union:1;
}
function minhash(tokens:Iterable<string>):number[] {
  const result=Array<number>(128).fill(0xffffffff);
  for(const token of tokens){let base=2166136261;for(const char of token)base=Math.imul(base^char.charCodeAt(0),16777619)>>>0;for(let seed=0;seed<128;seed++){let value=(base^Math.imul(seed+1,0x9e3779b1))>>>0;value=Math.imul(value^(value>>>16),0x85ebca6b)>>>0;value=Math.imul(value^(value>>>13),0xc2b2ae35)>>>0;value=(value^(value>>>16))>>>0;result[seed]=Math.min(result[seed]!,value);}}
  return result;
}
function components(nodes:string[],pairs:[string,string][]):string[][] {
  const parent=new Map(nodes.map((id)=>[id,id]));const find=(id:string):string=>{while(parent.get(id)!==id){parent.set(id,parent.get(parent.get(id)!)!);id=parent.get(id)!;}return id;};
  for(const [a,b] of pairs){const x=find(a),y=find(b);if(x!==y)parent.set(x<y?y:x,x<y?x:y);}
  const groups=new Map<string,string[]>();for(const id of nodes){const root=find(id);const group=groups.get(root);if(group)group.push(id);else groups.set(root,[id]);}return [...groups.values()].map((group)=>group.sort()).sort((a,b)=>a[0]!.localeCompare(b[0]!));
}
function labelClusters(symbols:ReadonlyMap<string,ClusterSymbol>,candidates:Candidate[]):void {
  const documents=candidates.map((cluster)=>cluster.members.flatMap((id)=>(symbols.get(id)?.qname??'').replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase().match(/[a-z][a-z0-9]{2,}/g)??[]));
  const frequency=new Map<string,number>();for(const doc of documents)for(const token of new Set(doc))frequency.set(token,(frequency.get(token)??0)+1);
  documents.forEach((doc,index)=>{const counts=new Map<string,number>();for(const token of doc)counts.set(token,(counts.get(token)??0)+1);candidates[index]!.tags=[...counts].sort((a,b)=>(b[1]*Math.log(1+documents.length/(frequency.get(b[0])??1)))-(a[1]*Math.log(1+documents.length/(frequency.get(a[0])??1)))||a[0].localeCompare(b[0])).slice(0,4).map(([token])=>token);const dominant=candidates[index]!.effects[0]?.split(':').at(-1);if(dominant)candidates[index]!.tags.push(dominant);});
}
export function clusterGraph(db:GraphDb) {
  const started=performance.now();const candidates:Candidate[]=[];
  // One snapshot serves labels and fingerprints; overlapping families must not
  // repeat an indexed symbol lookup for every membership occurrence.
  const symbols=new Map(rows<{id:string;qname:string;content_hash:string}>(db,'SELECT id,qname,content_hash FROM symbols ORDER BY id').map((row)=>[row.id,row]));
  const flows=rows<{id:string;entry_id:string;entry_kind:string}>(db,'SELECT id,entry_id,entry_kind FROM flows ORDER BY id');
  // Flows without first-party steps have no code of ours to group on; matching them
  // would only cluster on shared effects, and would pile into one oversized bucket.
  const signatures=new Map<string,Map<string,number>>();
  for(const flow of flows){const sig=signature(db,flow.id);if([...sig.keys()].some((key)=>key.startsWith('symbol:')))signatures.set(flow.id,sig);}
  const entryKind=new Map(flows.map((flow)=>[flow.id,flow.entry_kind]));
  const matchable=flows.filter((flow)=>signatures.has(flow.id));
  const sharesSymbol=(a:Map<string,number>,b:Map<string,number>)=>{for(const key of a.keys())if(key.startsWith('symbol:')&&b.has(key))return true;return false;};
  const buckets=new Map<string,number[]>();const pairs:[string,string][]=[];const checked=new Set<number>();
  // Ownership filtering collapses many flows to the same signature. Identical
  // matchable signatures with the same entry kind always reach Jaccard 1 and
  // share a symbol, so link them directly and run LSH once per distinct
  // signature and entry kind; the connected components are unchanged.
  const distinct:{id:string;signature:Map<string,number>}[]=[];const byKey=new Map<string,string>();
  for(const flow of matchable){const signed=signatures.get(flow.id)!;const key=JSON.stringify([flow.entry_kind,[...signed].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0)]);const first=byKey.get(key);if(first)pairs.push([first,flow.id]);else{byKey.set(key,flow.id);distinct.push({id:flow.id,signature:signed});}}
  distinct.forEach((flow,index)=>{const sketch=minhash(flow.signature.keys());for(let band=0;band<32;band++){const key=`${band}:${sketch.slice(band*4,band*4+4).join(',')}`;const bucket=buckets.get(key)??[];for(const other of bucket){const pair=other*distinct.length+index;if(checked.has(pair))continue;checked.add(pair);if(entryKind.get(flow.id)===entryKind.get(distinct[other]!.id)&&sharesSymbol(flow.signature,distinct[other]!.signature)&&jaccard(flow.signature,distinct[other]!.signature)>=0.65)pairs.push([distinct[other]!.id,flow.id]);}bucket.push(index);buckets.set(key,bucket);}});
  for(const group of components(matchable.map((flow)=>flow.id),pairs)){const keys=new Set(group.flatMap((id)=>[...signatures.get(id)!.keys()]));candidates.push({key:group.join(','),flows:group,kind:'family',members:[...keys].filter((key)=>key.startsWith('symbol:')).map((key)=>key.slice(7)).sort(),effects:[...keys].filter((key)=>key.startsWith('effect:')).map((key)=>key.slice(7)).sort(),tags:[]});}
  const graph=new Graph({type:'undirected',allowSelfLoops:false});
  for(const row of rows<{id:string}>(db,"SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.provenance='first_party' AND s.kind NOT IN ('file','namespace') ORDER BY s.id"))graph.addNode(row.id);
  for(const edge of rows<{src:string;dst:string;weight:number}>(db,"SELECT e.src,e.dst,e.confidence*COALESCE(k.weight,1) weight FROM edges e LEFT JOIN control_kinds k ON k.kind=e.type WHERE e.confidence>=0.5 ORDER BY e.src,e.dst,e.type")){
    if(edge.src===edge.dst||!graph.hasNode(edge.src)||!graph.hasNode(edge.dst))continue;
    if(graph.hasEdge(edge.src,edge.dst))graph.updateEdgeAttribute(edge.src,edge.dst,'weight',(weight:number)=>weight+edge.weight);else graph.addEdge(edge.src,edge.dst,{weight:edge.weight});
  }
  let seed=0x5a671;const rng=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  const communities=graph.order?louvain(graph,{rng,randomWalk:false}):{};
  const groups=new Map<string,string[]>();for(const node of graph.nodes().sort()){const community=String(communities[node]);const group=groups.get(community);if(group)group.push(node);else groups.set(community,[node]);}
  const communityEdges=new Map<string,[string,string][]>();for(const edge of graph.edges()){const [a,b]=graph.extremities(edge);const key=String(communities[a]);if(key===String(communities[b])){const edges=communityEdges.get(key)??[];edges.push([a,b]);communityEdges.set(key,edges);}}
  // Candidate entries were never persisted or read. Exports obtain community
  // entry points from entry_points/cluster_members and families from their flows.
  for(const [key,group] of groups){const edges=communityEdges.get(key)??[];for(const connected of components(group,edges))candidates.push({key:connected.join(','),flows:[],kind:'community',members:connected,effects:[],tags:[]});}
  labelClusters(symbols,candidates);const memberKeys=new Map(candidates.map((cluster)=>[cluster,cluster.members.join(',')]));candidates.sort((a,b)=>a.kind.localeCompare(b.kind)||memberKeys.get(a)!.localeCompare(memberKeys.get(b)!));
  db.transaction(()=>{db.db.exec('DELETE FROM clusters');for(const cluster of candidates){
    const id=hash(`${cluster.kind}:${cluster.members.join(',')}:${cluster.key}`).slice(0,16);
    db.db.run('INSERT INTO clusters VALUES(?,?,?,?)',[id,cluster.kind,JSON.stringify(cluster.tags),fingerprint(symbols,cluster.members)]);
    for(const member of cluster.members)db.db.run('INSERT INTO cluster_members VALUES(?,?)',[id,member]);
    for(const flow of cluster.flows)db.db.run('INSERT INTO cluster_flows VALUES(?,?)',[id,flow]);
  }db.setMeta('clusters_stale','false');});
  return {clusters:candidates.length,seconds:(performance.now()-started)/1000};
}
