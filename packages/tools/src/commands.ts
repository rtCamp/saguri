import type { GraphDb } from '@saguri/core';
import * as query from '@saguri/query';
import type { Registry } from '@saguri/registry';
import { buildTools, withRegistrations, type ToolDef } from './tools.ts';

const schema=(properties:Record<string,unknown>,required:string[]=[])=>({type:'object',properties,required,additionalProperties:false});
const string=(description:string)=>({type:'string',description});
const number=(description:string)=>({type:'number',description});
const boolean=(description:string)=>({type:'boolean',description});
const symbol=(db:GraphDb,value:unknown)=>{const id=query.lookup(db,String(value));if(!id)throw new Error(`no symbol matches "${String(value)}"; use brief to find it`);return id;};
export function buildCommands(registry:Registry):readonly ToolDef[] {
  const old=new Map(buildTools(registry).map((tool)=>[tool.name,tool]));
  const rename=(from:string,name:string):ToolDef=>({...old.get(from)!,name});
  return [
    {...rename('context_pack','brief'),run:(db,args)=>query.contextPack(db,String(args.query),{budget:Math.min(24_000,Math.max(256,Number(args.budget??3000)*4)),limit:Number(args.limit??8)})},
    {name:'refs',description:'Callers or callees with file coordinates and confidence. Defaults to callers. Callees also list the hook callbacks the symbol registers or removes.',inputSchema:schema({symbol:string('Symbol name or stable short ID.'),callers:boolean('Incoming calls.'),callees:boolean('Outgoing calls, plus hook registrations.'),limit:number('Maximum results.'),min_confidence:number('Minimum confidence, default 0.5.'),provenance:{type:'array',items:{type:'string'},description:'Code origins.'}},['symbol']),run:(db,args)=>{const id=symbol(db,args.symbol);const options={limit:Number(args.limit??25),minConfidence:Math.max(0.5,Number(args.min_confidence??0.5)),...(typeof args.provenance==='string'?{provenance:args.provenance.split(',')}:{})};return args.callees?withRegistrations(db,query.callees(db,id,options),[id],options):query.callers(db,id,options);}},
    {name:'trace',description:'Breadth-first execution trace with confidence products, depth and fan-out caps. A downward trace also lists the hook callbacks registered or removed by traced first-party code.',inputSchema:schema({symbol:string('Start symbol.'),up:boolean('Trace callers instead.'),depth:number('Depth, default 8.'),fanout:number('Maximum edges per node, default 100.'),limit:number('Maximum returned nodes, default 200.')},['symbol']),run:(db,args)=>{const result=query.trace(db,symbol(db,args.symbol),{up:args.up===true,depth:Number(args.depth??8),fanout:Number(args.fanout??100),limit:Number(args.limit??200)});return args.up===true?result:withRegistrations(db,result,result.items.filter((item)=>item.depth===0||item.provenance==='first_party').map((item)=>item.id),{limit:Number(args.limit??200),minConfidence:0.5});}},
    {name:'path',description:'Shortest execution path across calls and registered framework hops.',inputSchema:schema({from:string('Start symbol.'),to:string('End symbol.'),max_depth:number('Maximum depth, default 8.')},['from','to']),run:(db,args)=>query.shortestPath(db,symbol(db,args.from),symbol(db,args.to),Number(args.max_depth??8))},
    rename('impact_of','impact'),{...rename('resolve_hook','hook'),run:(db,args)=>hookOrMiss(db,String(args.name),args.limit===undefined?undefined:Number(args.limit))},rename('find_entity','entity'),
    {name:'flow',description:'Stored execution flows, optionally filtered by entry symbol.',inputSchema:schema({symbol:string('Optional entry symbol.'),limit:number('Maximum flows, default 25.') }),run:(db,args)=>args.symbol?db.db.prepare('SELECT f.*,fs.node_id,fs.depth,fs.confidence FROM flows f JOIN flow_steps fs ON fs.flow_id=f.id WHERE f.entry_id=? ORDER BY f.id,fs.depth,fs.node_id').all(symbol(db,args.symbol)):db.db.prepare('SELECT * FROM flows ORDER BY id LIMIT ?').all(Math.max(1,Math.min(200,Number(args.limit??25))))},
    {name:'show',description:'Signature, doc and source for one or more symbols. Small declarations include full source; large ones include an outline of branches, exits and calls with line numbers.',inputSchema:schema({symbol:string('Symbol name, qualified name or ID; separate several with spaces or commas.')},['symbol']),run:(db,args)=>showSymbols(db,String(args.symbol))},
    {name:'source',description:'Bounded source excerpts inside an indexed declaration; literal find terms select nearby lines. Refuse stale or external files; redact secrets. Omitted lines are not evidence of absence.',inputSchema:schema({symbol:string('Symbol name or ID.'),find:string('Literal patterns separated by |; spaces and commas remain part of each pattern.'),tail:boolean('Prefer the end of the declaration; useful for final branches.'),context:number('Surrounding lines per match, default 3, maximum 8.'),lines:string('Maximum source lines (default 60, maximum 160), or an absolute file-line range such as 120-180 (up to 300 lines within the budget).'),budget:number('Approximate output-token limit, default 800.')},['symbol']),run:(db,args)=>query.sourceExcerpt(db,String(args.symbol),{...(typeof args.find==='string'?{find:args.find}:{}),tail:args.tail===true,...(typeof args.context==='number'?{context:args.context}:{}),...sourceLines(args.lines),...(typeof args.budget==='number'?{budget:args.budget}:/\d\s*[-:]\s*\d/.test(String(args.lines??''))?{budget:3000}:{})})},
    rename('status','status'),
  ];
}
/**
 * A hook lookup that finds nothing says so, and says how many registrations
 * had a name the index could not read -- otherwise "no handlers", "no such
 * hook" and "registered under a computed name" all print the same nothing.
 * Not an error exit: core hooks are often never registered in the repository.
 */
function hookOrMiss(db:GraphDb,name:string,limit?:number) {
  const hooks=query.resolveHook(db,name,limit);
  if(hooks.length)return hooks;
  const dynamic=query.unresolvedHookRegistrations(db);
  const sites=dynamic.sites.map((site)=>`${site.path}:${site.line}`).join(', ');
  return {items:[],total:0,error:`no hook named "${name}"${dynamic.total?`; ${dynamic.total} registration${dynamic.total===1?' uses':'s use'} a hook name that is not statically known, e.g. ${sites}`:''}`};
}
/** One symbol's detail; a declaration too large to inline carries an outline instead. */
function detail(db:GraphDb,id:string) {
  const found=query.getSymbol(db,id)!;
  if(found.inlineSource)return found;
  try{const outline=query.sourceOutline(db,id);return outline.full!==undefined&&outline.fullStart===found.lineStart?{...found,inlineSource:outline.full}:outline.full!==undefined||outline.lines.length?{...found,outline}:found;}catch{return found;}
}
/** `show a b,c` answers several symbols in one call; a name with spaces still resolves whole. */
function showSymbols(db:GraphDb,value:string) {
  const whole=query.lookup(db,value);
  const names=value.split(/[\s,]+/).filter(Boolean);
  if(whole||names.length<2)return detail(db,whole??symbol(db,value));
  const ids=names.map((name)=>[name,query.lookup(db,name)] as const);
  const missing=ids.filter(([,id])=>!id).map(([name])=>name);
  return {symbols:[...new Set(ids.flatMap(([,id])=>id?[id]:[]))].map((id)=>detail(db,id)),...(missing.length?{error:`no symbol matches ${missing.map((name)=>`"${name}"`).join(', ')}; use brief to find it`}:{})};
}
/** `--lines 60` caps the excerpt; `--lines 120-180` selects that file-line range. */
function sourceLines(value:unknown):{lines?:number;range?:[number,number]} {
  if(value===undefined)return {};
  const text=String(value).trim(),range=/^(\d+)\s*[-:]\s*(\d+)$/.exec(text);
  if(range)return {range:[Number(range[1]),Number(range[2])],lines:300};
  const lines=Number(text);
  if(text===''||!Number.isFinite(lines))throw new Error(`--lines must be a number or <start>-<end>, got "${text}"`);
  return {lines};
}
export function generateSkill(commands:readonly ToolDef[]):string {
  const routes:Record<string,string>={
    brief:'Unknown entry point only: `sgr brief <task words and names>`; returns graph context, small bodies and IDs to reuse. When the question names the symbols, skip brief and use show.',
    refs:'Direct callers: `sgr refs <symbol>`; callees and the hook callbacks it registers: `--callees`; `--provenance first_party` for project code only.',
    trace:'Multi-hop from one symbol: `sgr trace <symbol>` (`--up` for callers), with hook registrations made along the way; keep `--depth`/`--limit` small.',
    path:'How A reaches B: `sgr path <from> <to>`, including framework hops.',
    impact:'What a change could affect: `sgr impact <symbol>`, including hook dispatch.',
    hook:'Handlers, priorities and firing sites of a hook: `sgr hook <name>`.',
    entity:'Framework registrations, routes, schema: `sgr entity --name|--kind|--framework`.',
    flow:'Stored execution flows: `sgr flow --symbol <entry>`.',
    show:'Known symbols: `sgr show <a> <b> ... --body`. Batch every symbol you need in one call. Declarations that fit return full source; very large ones return an outline of branches, exits and calls with line numbers.',
    source:'Read part of a large body: `sgr source <symbol> --lines <start>-<end>` for lines picked from the outline, `--find "identifier|other"` for matching windows, or `--tail`.',
    status:'Freshness: `sgr status` (`--verify` checks disk); no index: `sgr index <repo>`.',
  };
  return `---
name: saguri
description: Explore indexed code behavior, callers, framework hooks, call paths and change impact with task-specific Saguri commands.
---

Pick the command that answers the missing fact; there is no mandatory first step. Use text search for literal text and config values.

${commands.map((command)=>`- ${routes[command.name]??`\`sgr ${command.name}${((command.inputSchema.required??[]) as string[]).map((arg)=>` <${arg}>`).join('')}\`: ${command.description.split('. ')[0]!.replace(/\.$/,'')}.`}`).join('\n')}

Each call costs a full round trip, so fewer, batched calls beat many small ones. Read only the lines a fact needs: start from \`show --body\`, use its outline to pick ranges, and do not re-read lines already shown. Graph edges establish relationships; branches, return values, exceptions and ordering need source. Empty or truncated graph results do not prove absence. Confidence below 0.5 is not an answer.

In the answer, keep the concrete facts the evidence established: for each function on the explained path, what it returns or produces (a closure, response object or ID kind) and any record it writes with exact fields or IDs, even if not asked. Drop narration before these when shortening. For unusual inputs, follow the exact operations the code performs, such as a call or an instanceof check, and the error they raise.

Output: \`--compact\` for graph results (refs, trace, path, impact, hook, flow); \`--json\` for full records; \`--budget\` caps tokens; \`--cursor\` continues truncated results.
`;
}
