import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphDb,entityId } from '@saguri/core';
import { formatResult } from './output.ts';

const hook=(handlers:any[],firedBy:any[]=[])=>({name:'gform_after_submission',kind:'action',framework:'wordpress',handlers,firedBy,truncated:false});

test('hook text displays callbacks, priorities, confidence and firing sites without invented ids',()=>{
  const result=[hook([{id:'handler12345',qname:'Forms::submit',path:'plugin.php',line:228,priority:20,confidence:0.95},{id:null,qname:'__return_false',path:null,line:null,priority:10,confidence:0.8,external:true,resolution:'external',registration:{path:'template.php',line:79}}],[{qname:'save',path:'form.php',line:30}])];
  const text=formatResult(result,{json:false}).text;
  assert.match(text,/wordpress action gform_after_submission/);assert.match(text,/plugin.php:228 Forms::submit id=handler1 priority=20 confidence=0.95/);
  assert.match(text,/external __return_false priority=10 confidence=0.8 resolution=external/);
  assert.match(text,/registered at template.php:79/);assert.match(text,/form.php:30 save/);
  assert.ok(!text.includes('id=\n'));assert.match(formatResult([hook([])],{json:false}).text,/Handlers: 0/);
});

test('large hook nested pages preserve every callback and firing site in text and JSON within the budget',()=>{
  const handlers=Array.from({length:130},(_,id)=>({id:`h${id}`,qname:`handler_${id}`,path:'plugin.php',line:id+10,priority:id%3,confidence:0.95}));
  const firedBy=Array.from({length:90},(_,id)=>({qname:`fire_${id}`,path:'plugin.php',line:id+200}));
  const value=[hook(handlers,firedBy),{...hook([]),name:'empty_hook'}];
  for(const json of [false,true]){
    const seenHandlers:string[]=[],seenFires:string[]=[];
    let cursor:string|undefined;let pages=0;
    do{
      const page=formatResult(value,{json,budget:400,...(cursor?{cursor}:{})});
      assert.ok(page.text.length<=1200);
      if(json){
        const result=JSON.parse(page.text);assert.ok(!result.error);
        for(const item of result.items){seenHandlers.push(...item.handlers.map((h:any)=>h.qname));seenFires.push(...item.firedBy.map((f:any)=>f.qname));}
        cursor=result.cursor??undefined;
      }else{
        assert.ok(!page.text.includes('exceeds the response budget'));
        seenHandlers.push(...[...page.text.matchAll(/\b(handler_\d+)\b/g)].map((m)=>m[1]!));
        seenFires.push(...[...page.text.matchAll(/\b(fire_\d+)\b/g)].map((m)=>m[1]!));
        cursor=page.text.match(/cursor=([\w-]+)/)?.[1];
      }
      assert.ok(++pages<300);
    }while(cursor);
    assert.ok(pages>1);assert.deepEqual(seenHandlers,handlers.map((h)=>h.qname));assert.deepEqual(seenFires,firedBy.map((f)=>f.qname));
  }
});

test('hook CLI text and JSON show the same resolved handlers',()=>{
  const root=mkdtempSync(join(tmpdir(),'saguri-hook-output-'));
  const db=GraphDb.open({root});
  try{
    db.db.run("INSERT INTO files(id,path,lang,content_hash,size,indexed_at) VALUES(1,'plugin.php','php','h',0,0)");
    db.db.run("INSERT INTO symbols(id,file_id,kind,name,qname,lang,line_start,line_end,col_start,col_end,off_start,off_end) VALUES('handler1',1,'function','submit','submit','php',228,230,0,0,0,5)");
    const id=entityId('wordpress','action','gform_after_submission');
    db.db.run("INSERT INTO entities(id,framework,kind,name) VALUES(?,'wordpress','action','gform_after_submission')",[id]);
    db.db.run("INSERT INTO edge_roles VALUES('wp:dispatches','dispatches')");
    db.db.run("INSERT INTO edges(src,dst,type,confidence,meta) VALUES(?,'handler1','wp:dispatches',0.95,?)",[id,JSON.stringify({priority:10})]);
    const run=(json:boolean)=>{
      const child=spawnSync(process.execPath,['packages/cli/src/bin.ts','hook','gform_after_submission','--repo',root,...(json?['--json']:[])],{encoding:'utf8'});
      assert.equal(child.status,0,child.stderr);return child.stdout;
    };
    const structured=JSON.parse(run(true));const text=run(false);
    assert.equal(structured.items[0].handlers.length,1);
    for(const handler of structured.items[0].handlers)assert.ok(text.includes(`${handler.path}:${handler.line} ${handler.qname}`));
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
