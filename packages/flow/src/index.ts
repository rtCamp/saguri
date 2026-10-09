import { createHash } from 'node:crypto';
import Graph from 'graphology';
import louvain from 'graphology-communities-louvain';
import type { GraphDb } from '@saguri/core';
import { trace } from '@saguri/query';

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const rows=<T>(db:GraphDb,sql:string)=>db.db.prepare(sql).all() as T[];
interface Member {id:string;qname:string;path:string;line_start:number;line_end:number;signature:string|null;summary:string;content_hash:string;}
interface Candidate {key:string;flows:string[];kind:string;members:string[];entries:string[];effects:string[];tags:string[];}
interface Stored {id:string;kind:string;members:Set<string>;}
function fingerprint(db:GraphDb,members:readonly string[]):string {
  const get=db.db.prepare('SELECT s.content_hash FROM symbols s WHERE s.id=?');
  return hash([...members].sort().map((id)=>`${id}:${(get.get(id) as {content_hash:string}|null)?.content_hash??''}`).join('\n'));
}
export function updateFlows(db:GraphDb, changedPaths?:readonly string[]) {
  const changed=new Set<string>();
  for(const path of changedPaths??[])for(const row of db.db.prepare('SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.path=?').all(path) as {id:string}[])changed.add(row.id);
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
      const previous=db.db.prepare('SELECT id FROM flows WHERE id=?').get(id);
      if(previous && changedPaths && !changed.has(entry.symbol_id) && !invalid.has(id))continue;
      const result=trace(db,entry.symbol_id,{depth:8,fanout:1000,limit:5000});
      db.db.run('DELETE FROM flows WHERE id=?',[id]);
      db.db.run('INSERT INTO flows VALUES(?,?,?,?)',[id,entry.symbol_id,entry.kind,hash(JSON.stringify(result.items.map((node)=>[node.id,node.confidence,node.depth])))]);
      for(const node of result.items)db.db.run('INSERT INTO flow_steps VALUES(?,?,?,?)',[id,node.id,node.depth,node.confidence]);
      if(result.truncated)db.setMeta('flows_truncated','true');
      recomputed++;
    }
  });
  return {entries:entries.length,recomputed,flows:rows<{count:number}>(db,'SELECT count(*) count FROM flows')[0]!.count};
}
function signature(db:GraphDb,flow:string):Map<string,number> {
  const signature=new Map<string,number>();
  for(const row of db.db.prepare("SELECT s.id FROM flow_steps fs JOIN symbols s ON s.id=fs.node_id JOIN files f ON f.id=s.file_id WHERE fs.flow_id=? AND f.provenance='first_party' ORDER BY s.id").all(flow) as {id:string}[])signature.set(`symbol:${row.id}`,1);
  for(const row of db.db.prepare("SELECT DISTINCT e.type,en.kind,en.name FROM flow_steps fs JOIN edges e ON e.src=fs.node_id JOIN entities en ON en.id=e.dst WHERE fs.flow_id=? AND e.confidence>=0.5 AND (e.type LIKE '%:writes' OR e.type LIKE '%:fires' OR e.type LIKE '%:calls_api') ORDER BY e.type,en.kind,en.name").all(flow) as {type:string;kind:string;name:string}[])signature.set(`effect:${row.type}:${row.kind}:${row.name}`,4);
  const entry=db.db.prepare('SELECT entry_kind FROM flows WHERE id=?').get(flow) as {entry_kind:string};signature.set(`entry:${entry.entry_kind}`,2);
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
  const groups=new Map<string,string[]>();for(const id of nodes){const root=find(id);groups.set(root,[...(groups.get(root)??[]),id]);}return [...groups.values()].map((group)=>group.sort()).sort((a,b)=>a[0]!.localeCompare(b[0]!));
}
function labelClusters(db:GraphDb,candidates:Candidate[]):void {
  const names=new Map(rows<{id:string;qname:string}>(db,'SELECT id,qname FROM symbols ORDER BY id').map((row)=>[row.id,row.qname]));
  const documents=candidates.map((cluster)=>cluster.members.flatMap((id)=>(names.get(id)??'').replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase().match(/[a-z][a-z0-9]{2,}/g)??[]));
  const frequency=new Map<string,number>();for(const doc of documents)for(const token of new Set(doc))frequency.set(token,(frequency.get(token)??0)+1);
  documents.forEach((doc,index)=>{const counts=new Map<string,number>();for(const token of doc)counts.set(token,(counts.get(token)??0)+1);candidates[index]!.tags=[...counts].sort((a,b)=>(b[1]*Math.log(1+documents.length/(frequency.get(b[0])??1)))-(a[1]*Math.log(1+documents.length/(frequency.get(a[0])??1)))||a[0].localeCompare(b[0])).slice(0,4).map(([token])=>token);const dominant=candidates[index]!.effects[0]?.split(':').at(-1);if(dominant)candidates[index]!.tags.push(dominant);});
}
export function clusterGraph(db:GraphDb) {
  const started=performance.now();const candidates:Candidate[]=[];
  const flows=rows<{id:string;entry_id:string}>(db,'SELECT id,entry_id FROM flows ORDER BY id');
  const signatures=new Map(flows.map((flow)=>[flow.id,signature(db,flow.id)]));const buckets=new Map<string,string[]>();const pairs:[string,string][]=[];const checked=new Set<string>();
  for(const flow of flows){const sketch=minhash(signatures.get(flow.id)!.keys());for(let band=0;band<32;band++){const key=`${band}:${sketch.slice(band*4,band*4+4).join(',')}`;const bucket=buckets.get(key)??[];for(const other of bucket){const pair=[other,flow.id].sort().join(':');if(checked.has(pair))continue;checked.add(pair);if(jaccard(signatures.get(flow.id)!,signatures.get(other)!)>=0.65)pairs.push([other,flow.id]);}bucket.push(flow.id);buckets.set(key,bucket);}}
  const byFlow=new Map(flows.map((flow)=>[flow.id,flow]));
  for(const group of components(flows.map((flow)=>flow.id),pairs)){const keys=new Set(group.flatMap((id)=>[...signatures.get(id)!.keys()]));candidates.push({key:group.join(','),flows:group,kind:'family',members:[...keys].filter((key)=>key.startsWith('symbol:')).map((key)=>key.slice(7)).sort(),entries:group.map((id)=>byFlow.get(id)!.entry_id).sort(),effects:[...keys].filter((key)=>key.startsWith('effect:')).map((key)=>key.slice(7)).sort(),tags:[]});}
  const graph=new Graph({type:'undirected',allowSelfLoops:false});
  for(const row of rows<{id:string}>(db,"SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.provenance='first_party' AND s.kind NOT IN ('file','namespace') ORDER BY s.id"))graph.addNode(row.id);
  for(const edge of rows<{src:string;dst:string;weight:number}>(db,"SELECT e.src,e.dst,e.confidence*COALESCE(k.weight,1) weight FROM edges e LEFT JOIN control_kinds k ON k.kind=e.type WHERE e.confidence>=0.5 ORDER BY e.src,e.dst,e.type")){
    if(edge.src===edge.dst||!graph.hasNode(edge.src)||!graph.hasNode(edge.dst))continue;
    if(graph.hasEdge(edge.src,edge.dst))graph.updateEdgeAttribute(edge.src,edge.dst,'weight',(weight:number)=>weight+edge.weight);else graph.addEdge(edge.src,edge.dst,{weight:edge.weight});
  }
  let seed=0x5a671;const rng=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  const communities=graph.order?louvain(graph,{rng,randomWalk:false}):{};
  const groups=new Map<string,string[]>();for(const node of graph.nodes().sort()){const community=String(communities[node]);groups.set(community,[...(groups.get(community)??[]),node]);}
  const communityEdges=new Map<string,[string,string][]>();for(const edge of graph.edges()){const [a,b]=graph.extremities(edge);const key=String(communities[a]);if(key===String(communities[b])){const edges=communityEdges.get(key)??[];edges.push([a,b]);communityEdges.set(key,edges);}}
  for(const [key,group] of groups){const edges=communityEdges.get(key)??[];for(const connected of components(group,edges))candidates.push({key:connected.join(','),flows:[],kind:'community',members:connected,entries:flows.filter((flow)=>connected.includes(flow.entry_id)).map((flow)=>flow.entry_id),effects:[],tags:[]});}
  labelClusters(db,candidates);candidates.sort((a,b)=>a.kind.localeCompare(b.kind)||a.members.join(',').localeCompare(b.members.join(',')));
  const previous=rows<{id:string;kind:string}>(db,'SELECT id,kind FROM clusters ORDER BY id').map((cluster):Stored=>({...cluster,members:new Set((db.db.prepare('SELECT symbol_id FROM cluster_members WHERE cluster_id=? ORDER BY symbol_id').all(cluster.id) as {symbol_id:string}[]).map((row)=>row.symbol_id))}));
  const oldByMember=new Map<string,Stored[]>();
  for(const old of previous)for(const member of old.members){const list=oldByMember.get(member)??[];list.push(old);oldByMember.set(member,list);}
  const matches=candidates.flatMap((cluster,index)=>{
    const overlaps=new Map<string,{old:Stored;count:number}>();
    for(const member of cluster.members)for(const old of oldByMember.get(member)??[]){if(old.kind!==cluster.kind)continue;const match=overlaps.get(old.id)??{old,count:0};match.count++;overlaps.set(old.id,match);}
    return [...overlaps.values()].map(({old,count})=>({index,id:old.id,score:count/(cluster.members.length+old.members.size-count)}));
  }).filter((match)=>match.score>=0.5).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)||a.index-b.index);
  const assigned=new Map<number,string>(),used=new Set<string>();for(const match of matches)if(!assigned.has(match.index)&&!used.has(match.id)){assigned.set(match.index,match.id);used.add(match.id);}
  db.transaction(()=>{db.db.exec('DELETE FROM clusters');candidates.forEach((cluster,index)=>{let id=assigned.get(index)??hash(`${cluster.kind}:${cluster.members.join(',')}:${cluster.key}`).slice(0,16);
      if(!assigned.has(index)){let ordinal=0;while(used.has(id))id=hash(`${cluster.kind}:${cluster.key}:${++ordinal}`).slice(0,16);}used.add(id);db.db.run('INSERT INTO clusters VALUES(?,?,?,?)',[id,cluster.kind,JSON.stringify(cluster.tags),fingerprint(db,cluster.members)]);for(const member of cluster.members)db.db.run('INSERT INTO cluster_members VALUES(?,?)',[id,member]);for(const flow of cluster.flows)db.db.run('INSERT INTO cluster_flows VALUES(?,?)',[id,flow]);});db.setMeta('clusters_stale','false');});
  return {clusters:candidates.length,seconds:(performance.now()-started)/1000};
}
export function exportClusters(db:GraphDb,changed=false) {
  const clusters=rows<{id:string;kind:string;tags:string;fingerprint:string}>(db,'SELECT * FROM clusters ORDER BY id');
  const output=[];
  for(const cluster of clusters){const previous=db.db.prepare('SELECT fingerprint FROM export_fingerprints WHERE cluster_id=?').get(cluster.id) as {fingerprint:string}|null;if(changed&&previous?.fingerprint===cluster.fingerprint)continue;
    const members=db.db.prepare('SELECT s.id,s.qname,f.path,s.line_start,s.line_end,s.signature,s.summary,s.content_hash FROM cluster_members cm JOIN symbols s ON s.id=cm.symbol_id JOIN files f ON f.id=s.file_id WHERE cm.cluster_id=? ORDER BY s.id').all(cluster.id) as Member[];
    const entries=cluster.kind==='family'?db.db.prepare('SELECT DISTINCT f.entry_id symbol_id,f.entry_kind kind FROM cluster_flows cf JOIN flows f ON f.id=cf.flow_id WHERE cf.cluster_id=? ORDER BY f.entry_id,f.entry_kind').all(cluster.id):db.db.prepare('SELECT DISTINCT ep.symbol_id,ep.kind FROM entry_points ep JOIN cluster_members cm ON cm.symbol_id=ep.symbol_id WHERE cm.cluster_id=? ORDER BY ep.symbol_id,ep.kind').all(cluster.id);
    const effects=db.db.prepare("SELECT DISTINCT e.type,en.kind,en.name FROM cluster_members cm JOIN edges e ON e.src=cm.symbol_id JOIN entities en ON en.id=e.dst WHERE cm.cluster_id=? AND e.confidence>=0.5 AND (e.type LIKE '%:writes' OR e.type LIKE '%:fires' OR e.type LIKE '%:calls_api') ORDER BY e.type,en.kind,en.name").all(cluster.id);
    output.push({id:cluster.id,kind:cluster.kind,tags:JSON.parse(cluster.tags),members,entry_points:entries,effects,fingerprint:cluster.fingerprint});
  }
  return output;
}
export function acknowledgeExport(db:GraphDb,clusters:readonly {id:string;fingerprint:string}[]):void {db.transaction(()=>{for(const cluster of clusters)db.db.run('INSERT INTO export_fingerprints VALUES(?,?) ON CONFLICT(cluster_id) DO UPDATE SET fingerprint=excluded.fingerprint',[cluster.id,cluster.fingerprint]);});}
