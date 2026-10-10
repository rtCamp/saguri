import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileContentHash, scanSecrets, type GraphDb } from '@saguri/core';
import { getSymbol, lookup } from './index.ts';

/** Literal-focused, bounded excerpts from the indexed version of a declaration. */
export function sourceExcerpt(db:GraphDb,symbol:string,options:{find?:string;context?:number;lines?:number;budget?:number;tail?:boolean}={}) {
  const id=lookup(db,symbol);if(!id)throw new Error(`no symbol matches "${symbol}"`);
  const detail=getSymbol(db,id)!;
  const root=realpathSync(db.info.root),path=realpathSync(resolve(root,detail.path));
  const inside=relative(root,path);
  if(inside==='..'||inside.startsWith('..'+(process.platform==='win32'?'\\':'/'))||isAbsolute(inside))throw new Error('source file is outside the indexed repository');
  const raw=readFileSync(path,'utf8');
  const file=db.db.prepare('SELECT content_hash FROM files WHERE path=?').get(detail.path) as {content_hash:string}|undefined;
  if(!file||fileContentHash(raw)!==file.content_hash)throw new Error('source changed since indexing; reindex before requesting excerpts');
  const finite=(value:number,min:number,max:number)=>{if(!Number.isFinite(value)||value<min)throw new Error('source limits must be finite and nonnegative');return Math.min(max,Math.floor(value));};
  const context=finite(options.context??3,0,8),maxLines=finite(options.lines??60,1,160);
  const cap=Math.min(24_000,Math.max(512,finite(options.budget??800,1,8000)*3))-350;
  const terms=[...new Set((options.find??'').split('|').map((term)=>term.trim()).filter(Boolean))];
  if(terms.length>64||terms.some((term)=>term.length>128))throw new Error('use at most 64 literal search terms of up to 128 characters');
  const source=scanSecrets(raw).source.split('\n');
  const begin=detail.lineStart-1,end=Math.min(source.length,detail.lineEnd);
  const matches:number[]=[];
  for(let i=begin;i<end;i++)if(!terms.length||terms.some((term)=>source[i]!.includes(term)))matches.push(i);
  const wanted=new Set<number>();
  for(const match of matches)for(let i=Math.max(begin,match-context);i<Math.min(end,match+context+1);i++)wanted.add(i);
  const selected:number[]=[];let size=0;
  for(const i of [...wanted].sort((a,b)=>options.tail?b-a:a-b)) {
    const cost=String(i+1).length+3+source[i]!.length;
    if(selected.length>=maxLines||size+cost>cap)break;
    selected.push(i);size+=cost;
  }
  selected.sort((a,b)=>a-b);
  const windows:{lineStart:number;lineEnd:number;source:string}[]=[];
  for(const i of selected){const previous=windows.at(-1);if(previous&&previous.lineEnd===i){previous.lineEnd=i+1;previous.source+='\n'+source[i];}else windows.push({lineStart:i+1,lineEnd:i+1,source:source[i]!});}
  return {id,name:detail.name,qname:detail.qname,path:detail.path,lineStart:detail.lineStart,lineEnd:detail.lineEnd,indexedHash:file.content_hash,windows,matchedLines:matches.map((i)=>i+1).filter((line)=>selected.includes(line-1)),totalMatches:matches.length,shownLines:selected.length,totalLines:end-begin,truncated:selected.length<wanted.size,excerpt:true};
}
