import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acknowledgeExport } from '@saguri/flow';
import type { GraphDb } from '@saguri/core';
import * as query from '@saguri/query';
import { exportClusters } from '@saguri/flow';
import type { Registry } from '@saguri/registry';
import { buildTools, type ToolDef } from './tools.ts';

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
    {name:'refs',description:'Callers or callees with file coordinates and confidence. Defaults to callers.',inputSchema:schema({symbol:string('Symbol name or stable short ID.'),callers:boolean('Incoming calls.'),callees:boolean('Outgoing calls.'),limit:number('Maximum results.'),min_confidence:number('Minimum confidence, default 0.5.'),provenance:{type:'array',items:{type:'string'},description:'Code origins.'}},['symbol']),run:(db,args)=>(args.callees?query.callees:query.callers)(db,symbol(db,args.symbol),{limit:Number(args.limit??25),minConfidence:Math.max(0.5,Number(args.min_confidence??0.5)),...(typeof args.provenance==='string'?{provenance:args.provenance.split(',')}:{})})},
    {name:'trace',description:'Breadth-first execution trace with confidence products, depth and fan-out caps.',inputSchema:schema({symbol:string('Start symbol.'),up:boolean('Trace callers instead.'),depth:number('Depth, default 8.'),fanout:number('Maximum edges per node, default 100.'),limit:number('Maximum returned nodes, default 200.')},['symbol']),run:(db,args)=>query.trace(db,symbol(db,args.symbol),{up:args.up===true,depth:Number(args.depth??8),fanout:Number(args.fanout??100),limit:Number(args.limit??200)})},
    {name:'path',description:'Shortest execution path across calls and registered framework hops.',inputSchema:schema({from:string('Start symbol.'),to:string('End symbol.'),max_depth:number('Maximum depth, default 8.')},['from','to']),run:(db,args)=>query.shortestPath(db,symbol(db,args.from),symbol(db,args.to),Number(args.max_depth??8))},
    rename('impact_of','impact'),rename('resolve_hook','hook'),rename('find_entity','entity'),
    {name:'flow',description:'Execution flows and clusters. Export includes membership fingerprints for Consumer.',inputSchema:schema({symbol:string('Optional entry symbol.'),export:boolean('Export execution clusters.'),changed:boolean('Only fingerprints changed since the last export.'),out:string('Write a complete export to .saguri/<filename>.json.'),limit:number('Maximum flows, default 25.') }),run:(db,args)=>{if(args.export&&db.getMeta('clusters_stale')==='true')throw new Error('clusters are stale; run sgr index <repo> --clusters-only first');if(args.export&&args.out){const filename=String(args.out);if(!/^[\w.-]+\.json$/.test(filename))throw new Error('--out must be a JSON filename inside .saguri');const clusters=exportClusters(db,args.changed===true);const path=join(db.info.root,'.saguri',filename);writeFileSync(path,JSON.stringify(clusters,null,2)+'\n');acknowledgeExport(db,clusters);return {path,clusters:clusters.length,truncated:false};}return args.export?exportClusters(db,args.changed===true):args.symbol?db.db.prepare('SELECT f.*,fs.node_id,fs.depth,fs.confidence FROM flows f JOIN flow_steps fs ON fs.flow_id=f.id WHERE f.entry_id=? ORDER BY f.id,fs.depth,fs.node_id').all(symbol(db,args.symbol)):db.db.prepare('SELECT * FROM flows ORDER BY id LIMIT ?').all(Math.max(1,Math.min(200,Number(args.limit??25))))}},
    rename('get_symbol','show'),rename('status','status'),
  ];
}
export function generateSkill(commands:readonly ToolDef[]):string {
  return `---\nname: saguri\ndescription: Use for structural questions in unfamiliar or large repos, framework hooks and events, and impact analysis.\n---\n\nStart structural exploration with \`sgr brief <task>\`. Reuse returned IDs and file coordinates. Signatures and summaries come from source and author comments. Confidence below 0.5 is never an answer.\n\nUse text search for literal text, known-name lookup, and config values. If no index exists, run \`sgr index <repo>\`. Check \`sgr status\` for freshness.\n\n${commands.map((command)=>`- \`sgr ${command.name}${((command.inputSchema.required??[]) as string[]).map((arg)=>` <${arg}>`).join('')}\`: ${command.description}`).join('\n')}\n\nUse \`--json\` for structured output, \`--budget\` for a token budget, and \`--cursor\` to continue truncated results. \`sgr trace <symbol> --up\` traces callers; \`sgr refs <symbol> --callees\` follows outgoing calls. \`sgr flow --export --json --changed\` exports changed clusters.\n`;
}
