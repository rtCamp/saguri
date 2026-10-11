import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GraphDb } from '@saguri/core';
import { clusterGraph } from './index.ts';

function fixture(check:(db:GraphDb)=>void){
  const db=GraphDb.open({path:':memory:'});
  try{
    db.db.run("INSERT INTO files(id,path,lang,content_hash,size,indexed_at) VALUES(1,'app.php','php','h',0,0)");
    db.db.run("INSERT INTO files(id,path,lang,content_hash,size,indexed_at,provenance) VALUES(2,'vendor.php','php','h',0,0,'third_party')");
    for(let n=0;n<12;n++)db.db.run("INSERT INTO symbols(id,file_id,kind,name,qname,lang,line_start,line_end,col_start,col_end,off_start,off_end) VALUES(?,?,'function',?,?,'php',1,1,0,0,0,5)",[`n${n}`,n===11?2:1,`n${n}`,`n${n}`]);
    check(db);
  }finally{db.close();}
}
function flow(db:GraphDb,id:string,kind:string,steps:string[]){
  db.db.run('INSERT INTO flows VALUES(?,?,?,?)',[id,steps[0]??'n11',kind,'h']);
  for(const step of steps)db.db.run('INSERT INTO flow_steps VALUES(?,?,0,1)',[id,step]);
}
function families(db:GraphDb):string[][]{
  return (db.db.prepare("SELECT id FROM clusters WHERE kind='family' ORDER BY id").all() as {id:string}[])
    .map(({id})=>(db.db.prepare('SELECT flow_id FROM cluster_flows WHERE cluster_id=? ORDER BY flow_id').all(id) as {flow_id:string}[]).map((row)=>row.flow_id))
    .sort((a,b)=>a[0]!.localeCompare(b[0]!));
}

test('deduplicated signatures retain weighted similarity links and separate entry kinds',()=>{
  fixture((db)=>{
    const shared=Array.from({length:10},(_,n)=>`n${n}`);
    flow(db,'a','listener',shared);
    flow(db,'b','listener',[...shared].reverse());
    flow(db,'c','listener',[...shared,'n10']);
    flow(db,'d','command',shared);
    flow(db,'e','command',[...shared,'n10']);
    clusterGraph(db);
    // Repeated symbols have lower IDF than c's unique symbol, so the default
    // weighted cutoff separates c even though unweighted Jaccard exceeds 0.65.
    assert.deepEqual(families(db),[['a','b'],['c'],['d','e']]);
    clusterGraph(db,{cutoff:0.5});
    assert.deepEqual(families(db),[['a','b','c'],['d','e']]);
    const snapshot=db.db.prepare('SELECT * FROM clusters ORDER BY id').all();
    clusterGraph(db,{cutoff:0.5});
    assert.deepEqual(families(db),[['a','b','c'],['d','e']]);
    assert.deepEqual(db.db.prepare('SELECT * FROM clusters ORDER BY id').all(),snapshot);
  });
});

test('flows without first-party symbols never form families',()=>{
  fixture((db)=>{
    db.db.run("INSERT INTO entities(id,framework,kind,name) VALUES('effect','wp','hook','save')");
    db.db.run("INSERT INTO edges(src,dst,type) VALUES('n11','effect','wp:fires')");
    flow(db,'empty-a','listener',[]);
    flow(db,'empty-b','listener',[]);
    flow(db,'vendor-a','listener',['n11']);
    flow(db,'vendor-b','listener',['n11']);
    clusterGraph(db);
    assert.deepEqual(families(db),[]);
  });
});

test('shared effects cannot merge flows with disjoint first-party symbols',()=>{
  fixture((db)=>{
    for(let n=0;n<3;n++){
      db.db.run("INSERT INTO entities(id,framework,kind,name) VALUES(?,'wp','hook',?)",[`effect${n}`,`save${n}`]);
      for(const symbol of ['n0','n1'])db.db.run("INSERT INTO edges(src,dst,type) VALUES(?,?,'wp:fires')",[symbol,`effect${n}`]);
    }
    flow(db,'a','listener',['n0']);
    flow(db,'b','listener',['n1']);
    clusterGraph(db);
    assert.deepEqual(families(db),[['a'],['b']]);
  });
});
