import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, globSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { GraphDb, withoutLocalPaths } from '@saguri/core';
import { status } from '@saguri/query';
import { acquireIndexLock } from '../../indexer/src/lock.ts';
import { ingest } from './pipeline.ts';

const BIN = join(import.meta.dirname, 'bin.ts');
const flags = (...names: string[]) => new Map<string, true>(['no-parallel', ...names].map((name) => [name, true]));
const git = (root: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' });
const readState = (root: string, name: string) => JSON.parse(readFileSync(join(root, '.saguri', name), 'utf8'));

/** A committed copy of the WordPress demo. */
async function withRepo(run: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'saguri-state-'));
  try {
    cpSync(new URL('../../../demos/wordpress/', import.meta.url), root, { recursive: true, filter: (path) => !path.includes('.saguri') });
    git(root, 'init', '-q'); git(root, 'add', '.'); git(root, 'commit', '-qm', 'init');
    await run(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
function assertNoLocalPaths(root: string): void {
  const files = globSync('.saguri/**', { cwd: root }).map((path) => join(root, path)).filter((path) => statSync(path).isFile());
  assert.ok(files.length >= 3);
  for (const file of files) for (const path of [root, homedir()]) assert.ok(!readFileSync(file).includes(path), `${file} contains ${path}`);
}

test('git status stays clean after an index, and no state file holds a local path', () => withRepo(async (root) => {
  await ingest(root, flags());
  assert.equal(git(root, 'status', '--porcelain'), '');
  await ingest(root, flags('full'));
  assert.equal(git(root, 'status', '--porcelain'), '');
  assertNoLocalPaths(root);
}));

/** Rewrite the state files the way 1.0.0 stored them. */
function toFirstRelease(root: string): void {
  const directory = join(root, '.saguri');
  rmSync(join(directory, '.gitignore'));
  const db = GraphDb.open({ root, path: join(directory, 'graph.sqlite') });
  db.setMeta('root', root); db.close();
  const status = readState(root, 'status.json');
  writeFileSync(join(directory, 'status.json'), JSON.stringify({ ...status, root, snapshot_identity: { ...status.snapshot_identity, repo_root: root } }));
}

test('state written by 1.0.0 still opens, and index rewrites it without local paths', () => withRepo(async (root) => {
  await ingest(root, flags()); toFirstRelease(root);
  const db = GraphDb.open({ root, readonly: true });
  try { assert.equal(status(db).root, root); assert.ok(status(db).symbols > 0); } finally { db.close(); }
  const report = await ingest(root, flags('clusters-only'));
  assert.equal(report.status, 'ok');
  assertNoLocalPaths(root);
  assert.ok(!git(root, 'status', '--porcelain').includes('.saguri'));
}));

test('status prints the project root it was asked about, not the stored one', () => withRepo(async (root) => {
  await ingest(root, flags());
  assert.equal(readState(root, 'status.json').root, '.');
  const result = JSON.parse(execFileSync(process.execPath, [BIN, 'status', '--repo', root, '--json'], { encoding: 'utf8' }));
  assert.equal(result.root, root);
  assert.equal(result.snapshot_identity.repo_root, root);
}));

test('index --json prints one JSON document on stdout and nothing else', () => withRepo(async (root) => {
  const index = (...args: string[]) => spawnSync(process.execPath, [BIN, 'index', root, '--json', ...args], { encoding: 'utf8' });
  for (const args of [[], [], ['--full', '--workers', '2'], ['--clusters-only']]) {
    const result = index(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'ok');
    assert.equal(result.stdout, JSON.stringify(JSON.parse(result.stdout)) + '\n');
  }
  const release = acquireIndexLock(root);
  try {
    const locked = index();
    assert.equal(locked.status, 73); assert.equal(locked.stdout, ''); assert.match(locked.stderr, /^error: /);
  } finally { release(); }
}));

test('stored error text names no local path', () => {
  const failed = [{ path: 'a.php', error: `ENOENT: open '${join('/work/app', 'a.php')}'` }, { path: 'b.php', error: `cannot load ${join(homedir(), 'grammar.node')}` }];
  assert.deepEqual(withoutLocalPaths(failed, '/work/app').map((item) => item.error), ["ENOENT: open 'a.php'", 'cannot load ~/grammar.node']);
});
