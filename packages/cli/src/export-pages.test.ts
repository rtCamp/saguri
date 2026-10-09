import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatResult } from './output.ts';

test('large cluster members paginate within the cap and acknowledge only complete clusters', () => {
  const members=Array.from({length:1000},(_,id)=>({id:String(id),path:'app.ts',qname:`member_${id}`,summary:'Author summary.'}));
  const cluster={id:'cluster',kind:'community',tags:['app'],members,entry_points:[],effects:[],fingerprint:'fingerprint'};
  const seen:any[]=[];let cursor:string|undefined;let pages=0;
  do {
    const formatted=formatResult([cluster],{json:true,budget:1000,...(cursor?{cursor}:{})});
    assert.ok(formatted.text.length<=3000);
    const result=JSON.parse(formatted.text);assert.equal(result.items.length,1);
    const chunk=result.items[0];assert.equal(chunk.pages.members.offset,seen.length);seen.push(...chunk.members);
    if(result.truncated){assert.deepEqual(formatted.emitted,[]);assert.ok(result.cursor);}
    else assert.deepEqual(formatted.emitted,[cluster]);
    cursor=result.cursor??undefined;assert.ok(++pages<100);
  } while(cursor);
  assert.deepEqual(seen,members);assert.ok(pages>1);
});
