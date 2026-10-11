import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphDb } from '@saguri/core';
import { acknowledgeExport, exportClusters } from '@saguri/consumer';
import { ingest } from './pipeline.ts';

test('fresh, edit-and-revert and deletion histories publish identical graph bytes', async()=>{
  const root=mkdtempSync(join(tmpdir(),'saguri-canonical-'));
  const fresh=mkdtempSync(join(tmpdir(),'saguri-canonical-fresh-'));
  const flags=new Map<string,string|true>([['no-parallel',true],['canonical',true]]);
  const source='export function first() { return second(); }';
  const bytes=(path:string)=>readFileSync(join(path,'.saguri','graph.sqlite'));
  try {
    for(const path of [root,fresh]){writeFileSync(join(path,'a.js'),source);writeFileSync(join(path,'b.js'),'export function second() { return 1; }');}
    await ingest(root,flags);const original=bytes(root);
    const db=GraphDb.open({root});acknowledgeExport(db,exportClusters(db));db.close();assert.ok(original.equals(bytes(root)));
    writeFileSync(join(root,'a.js'),source+'\n// edit');await ingest(root,flags);
    writeFileSync(join(root,'a.js'),source);await ingest(root,flags);assert.ok(original.equals(bytes(root)));
    await ingest(fresh,flags);assert.ok(original.equals(bytes(fresh)));
    for(const path of [root,fresh])rmSync(join(path,'b.js'));
    rmSync(join(fresh,'.saguri'),{recursive:true});await ingest(root,flags);await ingest(fresh,flags);
    assert.ok(bytes(root).equals(bytes(fresh)));
  }finally{for(const path of [root,fresh])rmSync(path,{recursive:true,force:true});}
});

test('framework fixture bytes survive an edit and revert', async()=>{
  const root=mkdtempSync(join(tmpdir(),'saguri-canonical-pack-'));
  try {
    cpSync(new URL('../../../demos/wordpress/',import.meta.url),root,{recursive:true,filter:(path)=>!path.includes('.saguri')});
    const flags=new Map<string,string|true>([['no-parallel',true],['canonical',true]]);
    await ingest(root,flags);const graph=()=>readFileSync(join(root,'.saguri','graph.sqlite'));const original=graph();
    const path=join(root,'plugin.php'),source=readFileSync(path,'utf8');
    writeFileSync(path,source+'\n// edit');await ingest(root,flags);writeFileSync(path,source);await ingest(root,flags);
    assert.ok(original.equals(graph()));
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('pooled multi-batch edits, reverts and deletions converge to fresh graph bytes', async()=>{
  const root=mkdtempSync(join(tmpdir(),'saguri-canonical-pool-'));
  const fresh=mkdtempSync(join(tmpdir(),'saguri-canonical-pool-fresh-'));
  const flags=new Map<string,string|true>([['workers','4'],['canonical',true]]);
  const source=(i:number)=>`export function run${i}() { return ${i}; }`;
  const bytes=(path:string)=>readFileSync(join(path,'.saguri','graph.sqlite'));
  try {
    for(let i=0;i<144;i++)for(const path of [root,fresh])writeFileSync(join(path,`module${i}.js`),source(i));
    await ingest(root,flags);const original=bytes(root);
    // Invalidate more than a batch; add declarations to exercise shape changes.
    for(let i=0;i<72;i++)for(const path of [root,fresh])writeFileSync(join(path,`module${i}.js`),source(i)+`\nexport function added${i}(){ return run${i}(); }`);
    await ingest(root,flags);await ingest(fresh,flags);assert.ok(bytes(root).equals(bytes(fresh)));
    for(let i=0;i<72;i++)for(const path of [root,fresh])writeFileSync(join(path,`module${i}.js`),source(i));
    await ingest(root,flags);assert.ok(original.equals(bytes(root)));
    await ingest(fresh,flags);assert.ok(original.equals(bytes(fresh)));
    for(let i=0;i<70;i++)for(const path of [root,fresh])rmSync(join(path,`module${i}.js`));
    rmSync(join(fresh,'.saguri'),{recursive:true});await ingest(root,flags);await ingest(fresh,flags);
    assert.ok(bytes(root).equals(bytes(fresh)));
  }finally{for(const path of [root,fresh])rmSync(path,{recursive:true,force:true});}
});

test('canonical upgrade retains legacy export receipts outside the graph', async()=>{
  const root=mkdtempSync(join(tmpdir(),'saguri-receipt-'));
  try {
    writeFileSync(join(root,'a.js'),'export function f(){ return 1; }');
    const flags=new Map<string,string|true>([['no-parallel',true]]);await ingest(root,flags);
    let db=GraphDb.open({root});const clusters=exportClusters(db);
    for(const cluster of clusters)db.db.run('INSERT INTO export_fingerprints VALUES(?,?)',[cluster.id,cluster.fingerprint]);db.close();
    await ingest(root,flags);db=GraphDb.open({root});try{assert.deepEqual(exportClusters(db,true),[]);assert.deepEqual(db.db.prepare('SELECT * FROM export_fingerprints').all(),[]);}finally{db.close();}
  }finally{rmSync(root,{recursive:true,force:true});}
});
