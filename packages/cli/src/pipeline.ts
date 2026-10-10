import { indexGraph, type GraphIndexOptions } from '@saguri/engine';

export function graphOptions(flags:ReadonlyMap<string,string|true>):GraphIndexOptions {
  return {full:flags.get('full')===true,parallel:flags.get('no-parallel')===true?false:flags.has('workers')?Number(flags.get('workers')):true,canonical:flags.get('canonical')===true,skipResolve:flags.get('no-resolve')===true,skipPasses:flags.get('no-passes')===true,clustersOnly:flags.get('clusters-only')===true,clusters:flags.get('no-clusters')!==true};
}

export function ingest(root:string,flags:ReadonlyMap<string,string|true>) {
  return indexGraph(root,graphOptions(flags));
}
