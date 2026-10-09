import type { GraphDb } from '@saguri/core';

export interface TraceNode { id:string; qname:string; path:string; line:number; kind:string; provenance:string; depth:number; confidence:number; via:string|null; parent:string|null; }
export interface TraceResult { items:TraceNode[]; truncated:boolean; depth:number; visited:number; }
function details(db:GraphDb) {
  return db.db.prepare(`SELECT s.id,s.qname,f.path,s.line_start line,s.kind,f.provenance FROM symbols s JOIN files f ON f.id=s.file_id WHERE s.id=? UNION ALL SELECT id,name qname,'' path,0 line,kind,'first_party' provenance FROM entities WHERE id=?`);
}
export function trace(db:GraphDb, id:string, options:{up?:boolean;depth?:number;fanout?:number;limit?:number;minConfidence?:number}={}):TraceResult {
  const maxDepth=Math.max(0,Math.min(32,options.depth??8)), fanout=Math.max(1,Math.min(1000,options.fanout??100)), limit=Math.max(1,Math.min(5000,options.limit??200));
  const floor=Math.max(0.5,options.minConfidence??0.5);
  const edge=db.db.prepare(`SELECT ${options.up?'src':'dst'} id,type,confidence FROM edges WHERE ${options.up?'dst':'src'}=? AND confidence>=? AND (type IN ('calls','constructs') OR type IN(SELECT kind FROM control_kinds)) ORDER BY COALESCE(json_extract(meta,'$.priority'),10),type,${options.up?'src':'dst'} LIMIT ?`);
  const node=details(db); const seen=new Set<string>([id]); const queue:[string,number,number,string|null,string|null][]=[[id,0,1,null,null]];const items:TraceNode[]=[];let truncated=false;
  for(let at=0;at<queue.length;at++){
    if(items.length>=limit){truncated=true;break;}
    const [current,depth,confidence,via,parent]=queue[at]!;
    const found=node.get(current,current) as Omit<TraceNode,'depth'|'confidence'|'via'|'parent'>|null;
    if(!found)continue;
    items.push({...found,depth,confidence,via,parent});
    if(['platform','third_party','generated'].includes(found.provenance))continue;
    const next=edge.all(current,floor,fanout+1) as {id:string;type:string;confidence:number}[];
    if(depth>=maxDepth){if(next.length)truncated=true;continue;}
    if(next.length>fanout)truncated=true;
    for(const step of next.slice(0,fanout)){
      if(seen.has(step.id))continue;
      const product=confidence*step.confidence;if(product<floor)continue;
      if(seen.size>=limit){truncated=true;continue;}
      seen.add(step.id);queue.push([step.id,depth+1,product,step.type,current]);
    }
  }
  return {items,truncated,depth:maxDepth,visited:seen.size};
}
export function shortestPath(db:GraphDb,from:string,to:string,maxDepth=8):TraceNode[]|null {
  maxDepth=Math.max(0,Math.min(32,maxDepth));
  const next=(up:boolean)=>db.db.prepare(`SELECT ${up?'src':'dst'} id,type,confidence FROM edges WHERE ${up?'dst':'src'}=? AND confidence>=0.5 AND (type IN('calls','constructs') OR type IN(SELECT kind FROM control_kinds)) ORDER BY ${up?'src':'dst'},type`);
  const outgoing=next(false),incoming=next(true),node=details(db);
  const forward=new Map<string,{parent:string|null;depth:number;via:string|null;confidence:number;total:number}>([[from,{parent:null,depth:0,via:null,confidence:1,total:1}]]);
  const backward=new Map<string,{parent:string|null;depth:number;via:string|null;confidence:number;total:number}>([[to,{parent:null,depth:0,via:null,confidence:1,total:1}]]);
  let left=[from],right=[to],meeting:string|null=from===to?from:null;
  for(let depth=0;depth<maxDepth&&!meeting&&left.length&&right.length;depth++){
    const up=right.length<left.length;const frontier=up?right:left,own=up?backward:forward,other=up?forward:backward;const following:string[]=[];let best=Infinity;
    for(const current of frontier){
      const record=own.get(current)!;if(record.depth>=maxDepth)continue;
      const info=node.get(current,current) as {provenance:string}|null;
      if(!up && current!==from && ['platform','third_party','generated'].includes(info?.provenance??''))continue;
      for(const step of (up?incoming:outgoing).all(current) as {id:string;type:string;confidence:number}[]){
        const product=record.total*step.confidence;if(product<0.5)continue;
        if(!own.has(step.id)){own.set(step.id,{parent:current,depth:record.depth+1,via:step.type,confidence:step.confidence,total:product});following.push(step.id);}
        const total=own.get(step.id)!.depth+(other.get(step.id)?.depth??Infinity);
        if(total<=maxDepth&&total<best&&own.get(step.id)!.total*(other.get(step.id)?.total??0)>=0.5){best=total;meeting=step.id;}
      }
    }
    if(up)right=following;else left=following;
  }
  if(!meeting)return null;
  const ids:string[]=[];for(let id:string|null=meeting;id;id=forward.get(id)?.parent??null)ids.unshift(id);
  for(let id=backward.get(meeting)?.parent??null;id;id=backward.get(id)?.parent??null)ids.push(id);
  let confidence=1;
  return ids.map((id,depth)=>{const info=node.get(id,id) as TraceNode;const record=depth===0?null:(depth<=forward.get(meeting!)!.depth?forward.get(id):backward.get(ids[depth-1]!));confidence*=record?.confidence??1;return {...info,depth,confidence,via:record?.via??null,parent:ids[depth-1]??null};}).filter(Boolean);
}
