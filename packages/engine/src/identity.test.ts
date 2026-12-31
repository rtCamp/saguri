import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { GraphDb, fileContentHash } from '@saguri/core';
import { indexGraph } from './index.ts';
import { observeGit, snapshotIdentity, validateSourceSha, verifyGitIndexedBlobs } from './identity.ts';

const snapshot = (root: string) => JSON.parse(readFileSync(join(root, '.saguri', 'status.json'), 'utf8'));

test('archive source SHA is a caller assertion, survives no-op, and clears after source edits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-source-archive-'));
  try {
    writeFileSync(join(root, 'app.js'), 'export function start(){return 1;}');
    const first = await indexGraph(root, { parallel: false, sourceSha: 'd4545fb0bf13' });
    assert.equal(first.status, 'ok');
    const original = snapshot(root).snapshot_identity;
    assert.equal(original.source_sha, 'd4545fb0bf13');
    assert.equal(original.source_sha_origin, 'caller');
    assert.equal(original.source_sha_verified, false);
    assert.equal(original.clean, null);
    assert.equal(original.snapshot_verified, true);
    assert.equal(original.git_head, null);
    const noOp = await indexGraph(root, { parallel: false });
    assert.ok('parsed' in noOp);
    assert.equal(noOp.parsed, 0);
    assert.equal(snapshot(root).source_sha, 'd4545fb0bf13');
    writeFileSync(join(root, 'app.js'), 'export function start(){return 2;}');
    await indexGraph(root, { parallel: false });
    const edited = snapshot(root).snapshot_identity;
    assert.notEqual(edited.indexed_content_hash, original.indexed_content_hash);
    assert.equal(edited.source_sha, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Git cleanliness excludes Saguri output and records dirty source honestly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-source-git-'));
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    git('init');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(root, 'app.js'), 'export function start(){return 1;}');
    git('add', 'app.js');
    git('commit', '-m', 'fixture');
    await indexGraph(root, { parallel: false });
    const clean = snapshot(root).snapshot_identity;
    assert.equal(clean.source_sha, git('rev-parse', 'HEAD'));
    assert.equal(clean.source_sha_origin, 'git');
    assert.equal(clean.clean, true);
    assert.equal(clean.source_sha_verified, true);
    assert.equal(observeGit(root).clean, true);
    writeFileSync(join(root, 'app.js'), 'export function start(){return 2;}');
    await indexGraph(root, { parallel: false });
    const dirty = snapshot(root).snapshot_identity;
    assert.equal(dirty.clean, false);
    assert.equal(dirty.source_sha_verified, false);
    assert.equal(dirty.snapshot_verified, true);
    const head = dirty.git_head;
    git('commit', '--allow-empty', '-m', 'later');
    await indexGraph(root, { clustersOnly: true });
    assert.equal(snapshot(root).indexed_head, head);
    assert.equal(snapshot(root).snapshot_identity.source_sha, head);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot identity rejects unstable Git observations and validates caller SHAs', () => {
  assert.throws(() => validateSourceSha('not-a-commit'), /hexadecimal/);
  assert.equal(validateSourceSha('ABCDEF123'), 'abcdef123');
  const db = GraphDb.open({ path: ':memory:' });
  try {
    const identity = snapshotIdentity(db, {
      before: { head: 'a'.repeat(40), clean: true, state: '' },
      after: { head: 'b'.repeat(40), clean: true, state: '' },
      verified: true,
      indexedAt: null,
      pipelineStamp: 'test',
    });
    assert.equal(identity.snapshot_verified, false);
    assert.equal(identity.source_sha_verified, false);
    assert.equal(identity.source_sha, null);
    assert.equal(identity.git_head, null);
  } finally {
    db.close();
  }
});

test('source identity remains outside canonical graph bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-source-canonical-'));
  try {
    writeFileSync(join(root, 'app.js'), 'export function start(){return 1;}');
    await indexGraph(root, { parallel: false, canonical: true, sourceSha: 'a'.repeat(40) });
    const bytes = readFileSync(join(root, '.saguri', 'graph.sqlite'));
    const indexedAt = snapshot(root).snapshot_identity.indexed_at;
    assert.ok(indexedAt > 0);
    await indexGraph(root, { parallel: false, canonical: true, sourceSha: 'b'.repeat(40) });
    assert.ok(bytes.equals(readFileSync(join(root, '.saguri', 'graph.sqlite'))));
    assert.equal(snapshot(root).source_sha, 'b'.repeat(40));
    assert.equal(snapshot(root).snapshot_identity.indexed_at, indexedAt);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('clean Git refuses ignored indexed bytes and excludes tracked symlinks from discovery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-source-blobs-'));
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    git('init');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(root, '.gitignore'), 'ignored.js\n');
    writeFileSync(join(root, 'ignored.js'), 'export function ignored(){return 1;}');
    writeFileSync(join(root, 'target.txt'), 'export function linked(){return 2;}');
    symlinkSync('target.txt', join(root, 'linked.js'));
    git('add', '.gitignore', 'target.txt', 'linked.js');
    git('commit', '-m', 'fixture');
    const observed = observeGit(root);
    assert.equal(observed.clean, true);
    const db = GraphDb.open({ root, path: ':memory:' });
    try {
      db.db.run('INSERT INTO files(path,lang,content_hash,size,indexed_at) VALUES(?,NULL,?,0,0)', [
        'ignored.js',
        fileContentHash(readFileSync(join(root, 'ignored.js'))),
      ]);
      const identity = snapshotIdentity(db, {
        before: observed,
        after: observed,
        verified: true,
        indexedAt: 1,
        pipelineStamp: 'test',
      });
      assert.equal(identity.clean, true);
      assert.equal(identity.source_sha_verified, false);
      assert.equal(verifyGitIndexedBlobs(db, observed.head!), false);
    } finally {
      db.close();
    }
    await indexGraph(root, { parallel: false });
    const identity = snapshot(root).snapshot_identity;
    assert.equal(identity.clean, true);
    assert.equal(identity.snapshot_verified, true);
    assert.equal(identity.source_sha_verified, true);
    const indexed = GraphDb.open({ root, local: true, readonly: true });
    try {
      assert.ok(!indexed.db.prepare('SELECT path FROM files WHERE path=?').get('linked.js'));
    } finally {
      indexed.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('caller SHA inheritance requires unchanged provenance as well as content', () => {
  const db = GraphDb.open({ path: ':memory:' });
  const observed = { head: null, clean: null, state: null };
  try {
    db.setMeta('provenance_signature', 'first');
    const previous = snapshotIdentity(db, {
      before: observed,
      after: observed,
      verified: true,
      indexedAt: 1,
      pipelineStamp: 'test',
      sourceSha: 'abcdef123',
    });
    db.setMeta('provenance_signature', 'second');
    const identity = snapshotIdentity(db, {
      before: observed,
      after: observed,
      verified: true,
      indexedAt: 2,
      pipelineStamp: 'test',
      previous,
    });
    assert.equal(identity.source_sha, null);
    assert.equal(identity.provenance_signature, 'second');
  } finally {
    db.close();
  }
});

test('non-UTF-8 indexed files still verify against committed blobs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-source-latin1-'));
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    git('init');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    writeFileSync(
      join(root, 'app.js'),
      Buffer.concat([
        Buffer.from('// caf'),
        Buffer.from([0xe9, 0xff]),
        Buffer.from('\nexport function start(){return 1;}\n'),
      ]),
    );
    git('add', 'app.js');
    git('commit', '-m', 'fixture');
    await indexGraph(root, { parallel: false });
    const identity = snapshot(root).snapshot_identity;
    assert.equal(identity.snapshot_verified, true);
    assert.equal(identity.source_sha_verified, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
