import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { ingest } from './pipeline.ts';
import { commitsSince } from '../../indexer/src/git.ts';
import { staleNotice } from './fast-status.ts';

test('index records HEAD and clusters-only cannot hide subsequent commits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-git-'));
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    git('init');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(root, 'app.js'), 'export function f() { return 1; }');
    git('add', 'app.js');
    git('commit', '-m', 'Initial fixture');
    await ingest(root, new Map([['no-parallel', true]]));
    const snapshot = () => JSON.parse(readFileSync(join(root, '.saguri', 'status.json'), 'utf8'));
    const head = snapshot().indexed_head;
    assert.equal(commitsSince(root, head).commits_since_index, 0);
    writeFileSync(join(root, 'app.js'), 'export function f() { return 2; }');
    git('commit', '-am', 'Next fixture');
    assert.equal(commitsSince(root, head).commits_since_index, 1);
    await ingest(root, new Map([['clusters-only', true]]));
    assert.equal(snapshot().indexed_head, head);
    const result = spawnSync(
      process.execPath,
      [new URL('./bin.ts', import.meta.url).pathname, 'status', '--repo', root, '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    const status = JSON.parse(result.stdout);
    assert.equal(status.commits_since_index, 1);
    assert.equal(status.stale, true);
    await ingest(root, new Map([['no-parallel', true]]));
    assert.equal(commitsSince(root, snapshot().indexed_head).commits_since_index, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('queries warn on stderr when the index lags HEAD', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-stale-'));
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  const query = () =>
    spawnSync(
      process.execPath,
      [new URL('./bin.ts', import.meta.url).pathname, 'search', 'f', '--repo', root],
      { encoding: 'utf8' },
    );
  try {
    git('init');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    writeFileSync(join(root, 'app.js'), 'export function f() { return 1; }');
    git('add', 'app.js');
    git('commit', '-m', 'Initial fixture');
    await ingest(root, new Map([['no-parallel', true]]));
    assert.equal(staleNotice(root), null);
    const fresh = query();
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.doesNotMatch(fresh.stderr, /stale/);
    writeFileSync(join(root, 'app.js'), 'export function f() { return 2; }');
    git('commit', '-am', 'Next fixture');
    assert.match(staleNotice(root) ?? '', /1 commit behind HEAD/);
    const stale = query();
    assert.equal(stale.status, 0, stale.stderr);
    assert.match(stale.stderr, /index is stale \(1 commit behind HEAD\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a subdirectory index ignores commits outside it and names a missing HEAD', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'saguri-mono-'));
  const root = join(repo, 'pkg');
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    git('init');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    mkdirSync(root);
    writeFileSync(join(root, 'app.js'), 'export function f() { return 1; }');
    writeFileSync(join(repo, 'other.txt'), 'a');
    git('add', '-A');
    git('commit', '-m', 'Initial fixture');
    await ingest(root, new Map([['no-parallel', true]]));
    writeFileSync(join(repo, 'other.txt'), 'b');
    git('commit', '-am', 'Outside pkg');
    assert.equal(staleNotice(root), null);
    writeFileSync(join(root, 'app.js'), 'export function f() { return 2; }');
    git('commit', '-am', 'Inside pkg');
    assert.match(staleNotice(root) ?? '', /1 commit behind HEAD/);
    const stale = spawnSync(
      process.execPath,
      [new URL('./bin.ts', import.meta.url).pathname, 'search', 'f', '--repo', root, '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(stale.status, 0, stale.stderr);
    JSON.parse(stale.stdout);
    assert.match(stale.stderr, /index is stale/);
    const path = join(root, '.saguri', 'status.json');
    const snapshot = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...snapshot, indexed_head: null }));
    assert.match(staleNotice(root) ?? '', /no git HEAD recorded/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
