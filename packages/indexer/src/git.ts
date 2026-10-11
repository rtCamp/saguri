import { spawnSync } from 'node:child_process';

export function gitHead(root: string): string | null {
  const result = spawnSync('git',['-C',root,'rev-parse','--verify','HEAD'],{encoding:'utf8'});
  return result.status === 0 ? result.stdout.trim() : null;
}
export function commitsSince(root: string, indexedHead: string | null) {
  const head = gitHead(root);
  if (head === indexedHead) return {head,commits_since_index:0,history_diverged:false};
  if (!head || !indexedHead) return {head,commits_since_index:null,history_diverged:true};
  const result = spawnSync('git',['-C',root,'rev-list','--left-right','--count',`${indexedHead}...${head}`],{encoding:'utf8'});
  if (result.status !== 0) return {head,commits_since_index:null,history_diverged:true};
  const [behind,ahead] = result.stdout.trim().split(/\s+/).map(Number);
  return {head,commits_since_index:ahead!,history_diverged:behind! > 0};
}
