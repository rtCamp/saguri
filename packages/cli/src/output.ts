import { createHash } from 'node:crypto';
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,12);
export function formatResult(value:any,options:{json:boolean;budget?:number;cursor?:string;body?:boolean}):{text:string;emitted:any[];truncated:boolean} {
  if(options.budget!==undefined&&(!Number.isFinite(options.budget)||options.budget<=0))throw new Error('--budget must be a positive number');
  const cap=Math.min(24_000,Math.max(512,Math.floor(options.budget??3000)*3));
  if(!options.body && value && !Array.isArray(value) && 'inlineSource' in value)value={...value,inlineSource:undefined};
  const key=Array.isArray(value)?null:Array.isArray(value?.items)?'items':Array.isArray(value?.symbols)?'symbols':null;
  const list=Array.isArray(value)?value:key?value[key]:null;
  const stamp=digest(value);let offset=0;
  if(options.cursor){try{const cursor=JSON.parse(Buffer.from(options.cursor,'base64url').toString());if(cursor.stamp!==stamp)throw new Error();offset=cursor.offset;if(!Number.isInteger(offset)||offset<0)throw new Error();}catch{throw new Error('invalid or stale cursor; repeat the query without --cursor');}}
  const emitted:any[]=[];let result:any=value;
  if(list){
    for(let index=offset;index<list.length;index++){
      const item=list[index];const next=Array.isArray(value)?{items:[...emitted,item],total:list.length}:{...value,[key!]:[...emitted,item]};
      if(JSON.stringify(next).length>cap-256)break;
      emitted.push(item);
    }
    const nextOffset=offset+emitted.length;const truncated=nextOffset<list.length||value?.truncated===true;
    result={...(Array.isArray(value)?{}:value),[key??'items']:emitted,total:value?.total??list.length,truncated,cursor:nextOffset<list.length?Buffer.from(JSON.stringify({stamp,offset:nextOffset})).toString('base64url'):null};
    if(!emitted.length&&nextOffset<list.length)result.error='An item exceeds the response budget; increase --budget or narrow the query.';
  }
  let text=JSON.stringify(result);
  if(text.length>cap){result={truncated:true,error:'Result exceeds the response budget; narrow the query.',preview:text.slice(0,Math.max(100,Math.floor(cap/2)))};text=JSON.stringify(result);}
  if(!options.json){
    const items=Array.isArray(result?.items)?result.items:Array.isArray(result?.symbols)?result.symbols:null;
    if(items){const groups=new Map<string,any[]>();for(const item of items){const path=item.path??'(graph)';groups.set(path,[...(groups.get(path)??[]),item]);}text=[...groups].map(([path,group])=>`${path}\n${group.map((item)=>`  ${item.line??item.lineStart??0} ${item.kind??''} ${item.qname??item.name??item.id??''} #${String(item.id??'').slice(0,8)}${item.signature?' '+item.signature:''}${item.summary?' — '+item.summary:''}`).join('\n')}`).join('\n');if(result.truncated)text+=`\n+more, cursor=${result.cursor??'narrow-query'}`;}else text=JSON.stringify(result,null,2);
  }
  return {text:text+'\n',emitted,truncated:result?.truncated===true};
}
