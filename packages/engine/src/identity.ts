import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileContentHash, type GraphDb } from '@saguri/core';
import { gitHead } from '../../indexer/src/git.ts';

export interface GitObservation {
  head: string | null;
  clean: boolean | null;
  state: string | null;
}

export interface SnapshotIdentity {
  repo_root: string;
  source_sha: string | null;
  source_sha_origin: 'git' | 'caller' | null;
  source_sha_verified: boolean;
  git_head: string | null;
  clean: boolean | null;
  snapshot_verified: boolean;
  indexed_content_hash: string;
  provenance_signature: string | null;
  indexed_at: number | null;
  saguri_ref: string | null;
  saguri_version: string;
  stamp: string | null;
  pipeline_stamp: string;
  schema_version: number;
}

/** Saguri output is not an input to the source snapshot's dirty state. */
export function observeGit(root: string): GitObservation {
  // One process reports both HEAD (`# branch.oid`) and the worktree state.
  const result = spawnSync(
    'git',
    [
      '-C',
      root,
      'status',
      '--porcelain=v2',
      '--branch',
      '--untracked-files=all',
      '--',
      '.',
      ':(exclude).saguri',
      ':(exclude).saguri/**',
      ':(exclude).codegraph',
      ':(exclude).codegraph/**',
    ],
    { encoding: 'utf8' },
  );
  const oid = result.status === 0 ? /^# branch\.oid ([0-9a-f]{40,64})$/m.exec(result.stdout)?.[1] : undefined;
  if (!oid) {
    const head = gitHead(root);
    return head ? { head, clean: null, state: null } : { head: null, clean: null, state: null };
  }
  const state = result.stdout
    .split('\n')
    .filter((line) => line && !line.startsWith('# '))
    .map((line) => `${line}\n`)
    .join('');
  return { head: oid, clean: state.length === 0, state };
}

export function validateSourceSha(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!/^[a-fA-F0-9]{7,64}$/.test(value))
    throw new Error('source SHA must contain 7–64 hexadecimal characters');
  return value.toLowerCase();
}

/** Hash only indexed source identity, independent of filesystem root and times. */
export function indexedContentHash(db: GraphDb): string {
  return fileContentHash(
    JSON.stringify(db.db.prepare('SELECT path,content_hash FROM files ORDER BY path').all()),
  );
}

/** The indexer hashes UTF-8 decoded text, so non-UTF-8 bytes must be decoded the same way (lossily) to match. */
function indexedHash(bytes: Buffer): string {
  return fileContentHash(bytes.toString('utf8'));
}

export function verifyIndexedFiles(db: GraphDb): { verified: boolean; changed: string[] } {
  const changed: string[] = [];
  for (const row of db.db.prepare('SELECT path,content_hash FROM files ORDER BY path').all() as {
    path: string;
    content_hash: string;
  }[]) {
    try {
      if (indexedHash(readFileSync(join(db.info.root, row.path))) !== row.content_hash)
        changed.push(row.path);
    } catch {
      changed.push(row.path);
    }
  }
  return { verified: changed.length === 0, changed };
}

/** A clean worktree alone does not prove indexed bytes are committed blobs. */
export function verifyGitIndexedBlobs(db: GraphDb, head: string): boolean {
  if (!/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(head)) return false;
  const tree = spawnSync('git', ['-C', db.info.root, 'ls-tree', '-r', '-z', head], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (tree.status !== 0) return false;
  const blobs = new Map<string, string>();
  for (const entry of tree.stdout.split('\0')) {
    const separator = entry.indexOf('\t');
    if (separator < 0) continue;
    const [mode, type, oid] = entry.slice(0, separator).split(' ');
    // Symlinks store the link path in Git, while the indexer reads target bytes.
    if (type === 'blob' && (mode === '100644' || mode === '100755') && oid)
      blobs.set(entry.slice(separator + 1), oid);
  }
  const algorithm = head.length === 64 ? 'sha256' : 'sha1';
  for (const row of db.db.prepare('SELECT path,content_hash FROM files ORDER BY path').all() as {
    path: string;
    content_hash: string;
  }[]) {
    const committed = blobs.get(row.path);
    if (!committed) return false;
    try {
      const bytes = readFileSync(join(db.info.root, row.path));
      if (indexedHash(bytes) !== row.content_hash) return false;
      const oid = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      if (oid !== committed) return false;
    } catch {
      return false;
    }
  }
  return true;
}

let cachedBuild: { ref: string | null; version: string } | undefined;
/** Saguri's own build does not change within a process. */
function buildIdentity(): { ref: string | null; version: string } {
  return (cachedBuild ??= readBuildIdentity());
}
function readBuildIdentity(): { ref: string | null; version: string } {
  const base = fileURLToPath(new URL('../../../', import.meta.url));
  const manifest = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8')) as { version: string };
  const info = join(base, 'build-info.json');
  if (existsSync(info)) {
    const build = JSON.parse(readFileSync(info, 'utf8')) as { ref?: string | null };
    return { ref: build.ref ?? null, version: manifest.version };
  }
  const gitRoot = spawnSync('git', ['-C', base, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return {
    ref: gitRoot.status === 0 && resolve(gitRoot.stdout.trim()) === resolve(base) ? gitHead(base) : null,
    version: manifest.version,
  };
}

export function snapshotIdentity(
  db: GraphDb,
  input: {
    before: GitObservation;
    after: GitObservation;
    verified: boolean;
    indexedAt: number | null;
    pipelineStamp: string;
    sourceSha?: string;
    previous?: SnapshotIdentity;
  },
): SnapshotIdentity {
  const contentHash = indexedContentHash(db);
  const provenanceSignature = db.getMeta('provenance_signature');
  const sameSnapshot =
    input.previous?.indexed_content_hash === contentHash &&
    input.previous.provenance_signature === provenanceSignature;
  const stableGit = input.before.head === input.after.head && input.before.state === input.after.state;
  const inherited =
    sameSnapshot && input.previous?.source_sha_origin === 'caller'
      ? (input.previous.source_sha ?? undefined)
      : undefined;
  const supplied = input.sourceSha ?? inherited;
  const sha = supplied ?? (stableGit ? input.after.head : null);
  const origin = supplied ? 'caller' : sha ? 'git' : null;
  const verified = input.verified && stableGit;
  const clean = stableGit ? input.after.clean : false;
  const build = buildIdentity();
  return {
    repo_root: db.info.root,
    source_sha: sha,
    source_sha_origin: origin,
    // Repository cleanliness is reported separately. Only indexed blobs must
    // match the revision; skipped code and unrelated data do not attest source.
    source_sha_verified: verified && origin === 'git' && sha !== null && verifyGitIndexedBlobs(db, sha),
    git_head: stableGit ? input.after.head : null,
    clean,
    snapshot_verified: verified,
    indexed_content_hash: contentHash,
    provenance_signature: provenanceSignature,
    indexed_at: input.indexedAt === 0 && sameSnapshot ? input.previous!.indexed_at : input.indexedAt,
    saguri_ref: build.ref,
    saguri_version: build.version,
    stamp: db.getMeta('stamp'),
    pipeline_stamp: input.pipelineStamp,
    schema_version: db.info.schemaVersion,
  };
}
