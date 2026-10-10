import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { sourceExcerpt } from '@saguri/query';
import { formatResult } from './output.ts';
import { parseArgs } from './index.ts';

async function fixture() {
  const root=mkdtempSync(join(tmpdir(),'sgr-excerpt-')),db=GraphDb.open({root});
  const content=['export function target() {',...Array.from({length:500},(_,i)=>`  // filler ${i}`),'  return needle();','}','export function unrelated() { return needle(); }'].join('\n');
  writeFileSync(join(root,'app.ts'),content);await index({root,db,registry:buildRegistry()});
  return {root,db,content,close(){db.close();rmSync(root,{recursive:true,force:true});}};
}
test('source windows preserve exact coordinates and stay inside the selected declaration',async()=>{
  const f=await fixture();try {
    const result=sourceExcerpt(f.db,'target',{find:'needle',context:1});
    assert.deepEqual(result.matchedLines,[502]);assert.equal(result.totalMatches,1);
    assert.deepEqual(result.windows,[{lineStart:501,lineEnd:503,source:'  // filler 499\n  return needle();\n}'}]);
    const text=formatResult(result,{json:false}).text;
    assert.match(text,/502:   return needle\(\)/);assert.match(text,/Omitted lines are not evidence of absence/);assert.doesNotMatch(text,/unrelated/);
    assert.ok(text.length<600);
    const args=parseArgs(['source','target','--find','needle','--context','1','--lines','3']);
    assert.equal(args.flags.get('find'),'needle');assert.equal(args.flags.get('context'),'1');assert.equal(args.flags.get('lines'),'3');
  }finally{f.close();}
});
test('source windows bound broad matches and reject invalid limits',async()=>{
  const f=await fixture();try {
    const result=sourceExcerpt(f.db,'target',{find:'filler',context:0,lines:4,budget:300});
    assert.equal(result.shownLines,4);assert.equal(result.truncated,true);
    assert.ok(formatResult(result,{json:false,budget:300}).text.length<=901);
    assert.throws(()=>sourceExcerpt(f.db,'target',{lines:NaN}),/finite/);
    assert.throws(()=>sourceExcerpt(f.db,'target',{budget:-1}),/finite/);
    assert.equal(sourceExcerpt(f.db,'target',{find:'absent'}).totalMatches,0);
    const phrase=sourceExcerpt(f.db,'target',{find:'return needle();',context:0});
    assert.deepEqual(phrase.matchedLines,[502]);
    const tail=sourceExcerpt(f.db,'target',{tail:true,lines:2});
    assert.deepEqual(tail.windows,[{lineStart:502,lineEnd:503,source:'  return needle();\n}'}]);
  }finally{f.close();}
});
test('source reads reject stale content and symlink escapes',async()=>{
  const f=await fixture(),outside=mkdtempSync(join(tmpdir(),'sgr-external-'));try {
    writeFileSync(join(f.root,'app.ts'),f.content+'\n// changed');
    assert.throws(()=>sourceExcerpt(f.db,'target'),/changed since indexing/);
    writeFileSync(join(outside,'outside.ts'),f.content);unlinkSync(join(f.root,'app.ts'));symlinkSync(join(outside,'outside.ts'),join(f.root,'app.ts'));
    assert.throws(()=>sourceExcerpt(f.db,'target'),/outside the indexed repository/);
  }finally{f.close();rmSync(outside,{recursive:true,force:true});}
});
test('live excerpts use the same secret redaction as the indexer',async()=>{
  const root=mkdtempSync(join(tmpdir(),'sgr-source-secret-')),db=GraphDb.open({root});
  try {
    const secret='ghp_'+'Abc123xyZ9'.repeat(4);
    writeFileSync(join(root,'app.ts'),`export function target() { const payload="${secret}"; return payload; }`);
    await index({root,db,registry:buildRegistry()});
    const text=formatResult(sourceExcerpt(db,'target',{find:'payload'}),{json:false}).text;
    assert.ok(!text.includes(secret));assert.match(text,/secret:sha256:/);
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});

test('literal code patterns keep their spaces and commas instead of broadening matches',async()=>{
  const root=mkdtempSync(join(tmpdir(),'sgr-source-pattern-')),db=GraphDb.open({root});
  try {
    writeFileSync(join(root,'app.ts'),'export function target(a: number, b: number) {\n  const noise = unrelated(b);\n  return combine(a, b);\n}');
    await index({root,db,registry:buildRegistry()});
    const exact=sourceExcerpt(db,'target',{find:'combine(a, b)',context:0});
    assert.deepEqual(exact.matchedLines,[3]);assert.equal(exact.totalMatches,1);
    assert.deepEqual(sourceExcerpt(db,'target',{find:'combine(a, b)|unrelated(b)',context:0}).matchedLines,[2,3]);
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
