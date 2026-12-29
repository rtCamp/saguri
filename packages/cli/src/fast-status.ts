import { readFileSync, existsSync, appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { commitsSince } from '../../indexer/src/git.ts';

/** Checks the index against the files on disk, adding what it finds to `result`. */
async function verify(root: string, result: Record<string, any>): Promise<void> {
  const { discoverIndexInputs } = await import('../../indexer/src/selection.ts');
  const { GraphDb, fileContentHash } = await import('@saguri/core');
  const { buildRegistry } = await import('@saguri/registry/packs');
  const { versionStamp } = await import('../../indexer/src/cache.ts');
  const { effectiveProvenanceRules, provenanceRulesSignature } =
    await import('../../indexer/src/provenance.ts');
  const registry = buildRegistry(),
    db = GraphDb.open({ root, local: true, readonly: true });
  try {
    const old = new Map(
      (
        db.db.prepare('SELECT path,content_hash FROM files').all() as {
          path: string;
          content_hash: string;
        }[]
      ).map((row) => [row.path, row.content_hash]),
    );
    // Caller rules belong to the last index; config rules are re-read below.
    const overrides = JSON.parse(db.getMeta('provenance_overrides') ?? '[]');
    const rules = effectiveProvenanceRules(root, registry, overrides);
    const found = discoverIndexInputs(root, registry, rules);
    const paths = [...found.paths, ...found.auxiliary];
    const changed: string[] = [];
    for (const file of paths) {
      try {
        if (old.get(file) !== fileContentHash(readFileSync(join(root, file), 'utf8'))) changed.push(file);
      } catch {
        changed.push(file);
      }
      old.delete(file);
    }
    changed.push(...old.keys());
    result.changed_files = changed.sort();
    result.stale ||= changed.length > 0;
    result.stamp_mismatch =
      db.getMeta('stamp') !== versionStamp(registry.packs().flatMap((pack) => pack.languages ?? []));
    result.stale ||= result.stamp_mismatch;
    result.provenance_mismatch = db.getMeta('provenance_signature') !== provenanceRulesSignature(rules);
    result.stale ||= result.provenance_mismatch;
    result.inventory_mismatch = db.getMeta('skipped_signature') !== found.skippedSignature;
    result.stale ||= result.inventory_mismatch || found.truncated;
    result.freshness = 'verified against disk';
  } finally {
    db.close();
  }
}

export async function fastStatus(argv: readonly string[]): Promise<number> {
  const repoAt = argv.indexOf('--repo'),
    inline = argv.find((arg) => arg.startsWith('--repo='));
  const root = resolve(inline?.slice(7) ?? (repoAt >= 0 ? argv[repoAt + 1] : undefined) ?? process.cwd());
  const path = join(root, '.saguri', 'status.json');
  if (!existsSync(path)) {
    process.stderr.write(`no index for ${root}; run sgr index ${root}\n`);
    return 1;
  }
  const result = JSON.parse(readFileSync(path, 'utf8'));
  result.root = root;
  if (result.snapshot_identity) result.snapshot_identity.repo_root = root;
  Object.assign(result, commitsSince(root, result.indexed_head ?? null));
  result.stale ||= result.commits_since_index !== 0 || result.history_diverged;
  const usage = readUsage(join(root, '.saguri', 'usage.json'));
  result.usage = {
    ...usage,
    tool_use_rate: usage.structural_prompts ? usage.tasks_with_tool / usage.structural_prompts : null,
  };
  if (argv.includes('--verify')) {
    await verify(root, result);
  }
  process.stdout.write(JSON.stringify(result, null, argv.includes('--json') ? undefined : 2) + '\n');
  return 0;
}
/** The usage counts, starting again from zero when the file is missing or was cut short. */
function readUsage(path: string) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { structural_prompts: 0, tasks_with_tool: 0, tool_calls: 0 };
  }
}
/** Counts a command. The counts are only statistics, so failing to write them never fails the command. */
export function logCommand(root: string, command: string): void {
  const directory = join(root, '.saguri');
  if (!existsSync(directory)) return;
  const path = join(directory, 'usage.json'),
    usage = readUsage(path);
  usage.tool_calls++;
  if (usage.current_prompt_used === false) {
    usage.tasks_with_tool++;
    usage.current_prompt_used = true;
  }
  try {
    // Renaming swaps the whole file at once, so another command never reads half of it.
    writeFileSync(`${path}.${process.pid}`, JSON.stringify(usage));
    renameSync(`${path}.${process.pid}`, path);
    appendFileSync(
      join(directory, 'usage.ndjson'),
      JSON.stringify({ kind: 'command', command, at: Date.now() }) + '\n',
    );
  } catch {}
}
/** A one-line stderr warning when the index lags git HEAD, or null when it is current or there is no snapshot. */
export function staleNotice(root: string): string | null {
  const path = join(root, '.saguri', 'status.json');
  if (!existsSync(path)) return null;
  const { indexed_head: indexed = null } = JSON.parse(readFileSync(path, 'utf8'));
  const { commits_since_index: behind, history_diverged: diverged } = commitsSince(root, indexed);
  if (behind === 0 && !diverged) return null;
  // No recorded HEAD means an older snapshot or one indexed while git changed, not a rewrite.
  const why =
    indexed === null
      ? 'no git HEAD recorded at last index'
      : diverged
        ? 'git history changed'
        : `${behind} commit${behind === 1 ? '' : 's'} behind HEAD`;
  return `warning: index is stale (${why}); results may be out of date. Run: sgr index "${root}"\n`;
}
