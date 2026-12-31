import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { GraphDb } from '@saguri/core';
import { shortestPath, lookup, trace } from '@saguri/query';
import { clusterGraph } from '@saguri/flow';
import { ingest } from './pipeline.ts';
import { install, uninstall } from './installer.ts';
import { parseDoc, docDrift } from '../../parse/src/docs.ts';
import { acquireIndexLock, IndexLocked } from '../../indexer/src/lock.ts';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { formatResult } from './output.ts';

const clusters = (db: GraphDb) =>
  db.db
    .prepare(
      'SELECT c.id,c.kind,c.fingerprint,(SELECT group_concat(symbol_id) FROM cluster_members WHERE cluster_id=c.id) members FROM clusters c ORDER BY c.id',
    )
    .all() as { id: string; kind: string; fingerprint: string; members: string }[];
const fixture = (name: string) => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-v2-'));
  cpSync(new URL(`../../../demos/${name}/`, import.meta.url), root, {
    recursive: true,
    filter: (source) => !source.includes('.saguri'),
  });
  return root;
};
test('WordPress route and hook hops, flow exports, incremental fingerprints and deleted facts', async () => {
  const root = fixture('wordpress');
  let db: GraphDb | undefined;
  try {
    const report = await ingest(root, new Map([['no-parallel', true]]));
    assert.equal(report.status, 'ok');
    db = GraphDb.open({ root });
    const from = lookup(db, 'submitInvoice')!,
      to = lookup(db, 'notify_accounting')!;
    const path = shortestPath(db, from, to)!;
    assert.deepEqual(
      path.map((step) => step.qname),
      ['submitInvoice', 'invoice_endpoint', 'save_invoice', 'invoice_saved', 'notify_accounting'],
    );
    assert.ok(path.at(-1)!.confidence > 0.5);
    assert.ok(trace(db, from).items.some((step) => step.id === to));
    const original = clusters(db);
    clusterGraph(db);
    assert.deepEqual(clusters(db), original);
    const fingerprints = new Map(original.map((cluster) => [cluster.id, cluster.fingerprint]));
    db.close();
    db = undefined;
    const file = join(root, 'invoice.js');
    writeFileSync(file, readFileSync(file, 'utf8').replace("method: 'POST'", "method: 'PUT'"));
    const next = await ingest(
      root,
      new Map([
        ['no-parallel', true],
        ['no-clusters', true],
      ]),
    );
    assert.ok('parsed' in next);
    assert.equal(next.parsed, 1);
    db = GraphDb.open({ root });
    assert.equal(db.getMeta('clusters_stale'), 'true');
    clusterGraph(db);
    const changed = clusters(db).filter((cluster) => fingerprints.get(cluster.id) !== cluster.fingerprint);
    assert.ok(changed.length > 0);
    assert.ok(changed.length < original.length);
    db.close();
    db = undefined;
    rmSync(join(root, 'plugin.php'));
    await ingest(root, new Map([['no-parallel', true]]));
    db = GraphDb.open({ root });
    assert.equal(lookup(db, 'save_invoice'), null);
    assert.equal(db.db.prepare("SELECT name FROM entities WHERE name='invoice_status'").get(), null);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test('Frappe client calls reach a whitelisted method and DocType effects', async () => {
  const root = fixture('frappe');
  let db: GraphDb | undefined;
  try {
    await ingest(root, new Map([['no-parallel', true]]));
    db = GraphDb.open({ root });
    const path = shortestPath(db, lookup(db, 'syncInvoice')!, lookup(db, 'sync_invoice')!)!;
    assert.equal(path[1]!.via, 'frappe:calls_method');
    assert.ok(db.db.prepare("SELECT dst FROM edges WHERE type='frappe:writes'").get());
    assert.equal(
      db.db
        .prepare("SELECT src FROM edges WHERE type='frappe:doc_event' AND src=?")
        .get(lookup(db, 'sync_invoice')!),
      null,
    );
    assert.ok(db.db.prepare("SELECT id FROM entities WHERE kind='patch'").all().length === 0);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test('shared cache avoids parsing in a second repo and redacts secrets everywhere', async () => {
  const roots = [mkdtempSync(join(tmpdir(), 'saguri-cache-')), mkdtempSync(join(tmpdir(), 'saguri-cache-'))];
  const cache = mkdtempSync(join(tmpdir(), 'saguri-shared-'));
  const previous = process.env.SAGURI_CACHE_DIR;
  process.env.SAGURI_CACHE_DIR = cache;
  const token = 'ghp_' + 'Abc123xyZ9'.repeat(4);
  const source = `/** Credential example ${token}. */\nexport function send() { return '${token}'; }\n`;
  try {
    for (let i = 0; i < roots.length; i++) {
      mkdirSync(join(roots[i]!, 'src'));
      writeFileSync(join(roots[i]!, `src/file${i}.js`), source);
      const db = GraphDb.open({ root: roots[i]! });
      try {
        const report = await index({ root: roots[i]!, db, registry: buildRegistry() });
        assert.equal(report.cacheHits, i);
        assert.equal(
          (db.db.prepare("SELECT name FROM symbols WHERE kind='file'").get() as { name: string }).name,
          `file${i}.js`,
        );
        assert.ok(!JSON.stringify(db.db.prepare('SELECT * FROM symbols').all()).includes(token));
        assert.ok(!readFileSync(db.info.path).includes(Buffer.from(token)));
      } finally {
        db.close();
      }
    }
  } finally {
    if (previous === undefined) delete process.env.SAGURI_CACHE_DIR;
    else process.env.SAGURI_CACHE_DIR = previous;
    for (const root of [...roots, cache]) rmSync(root, { recursive: true, force: true });
  }
});
test('PHPDoc, JSDoc, Google, NumPy and reST retain author summaries', () => {
  const php = parseDoc(
    '/** Save an invoice. More detail.\n * @param int $invoice Invoice ID\n * @return bool\n */',
  );
  assert.equal(php.summary, 'Save an invoice.');
  assert.equal(php.params[0]!.name, 'invoice');
  assert.ok(docDrift(php, 'function save($other)'));
  assert.equal(parseDoc(undefined).summary, '');
  assert.equal(
    parseDoc('/** Render {@link Invoice}.\n * @param {number} id - Identifier\n */').params[0]!.name,
    'id',
  );
  for (const doc of [
    'Save a record.\n\nArgs:\n    id (int): Identifier\nReturns:\n    bool: Saved',
    'Save a record.\n\nParameters\n----------\nid : int\n    Identifier\nReturns\n-------\nbool',
    'Save a record.\n\n:param id: Identifier\n:returns: Saved',
  ]) {
    const parsed = parseDoc(doc);
    assert.equal(parsed.summary, 'Save a record.');
    assert.equal(parsed.params[0]!.name, 'id');
    assert.ok(parsed.returns.length);
  }
});
test('installer preserves JSONC settings and uninstall retains user additions', () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-install-'));
  try {
    mkdirSync(join(root, '.claude'));
    const original = '{\n // keep this comment\n "permissions": {"allow": ["Read",],},\n}\n';
    writeFileSync(join(root, '.claude', 'settings.json'), original);
    writeFileSync(join(root, 'AGENTS.md'), 'Original instructions.\n');
    install({ root, preTool: true });
    const first = readFileSync(join(root, '.claude', 'settings.json'), 'utf8');
    assert.ok(first.includes('// keep this comment'));
    install({ root, preTool: true });
    assert.equal(readFileSync(join(root, '.claude', 'settings.json'), 'utf8'), first);
    writeFileSync(
      join(root, 'AGENTS.md'),
      readFileSync(join(root, 'AGENTS.md'), 'utf8') + 'User addition.\n',
    );
    uninstall(root);
    assert.equal(readFileSync(join(root, '.claude', 'settings.json'), 'utf8'), original);
    assert.ok(readFileSync(join(root, 'AGENTS.md'), 'utf8').includes('User addition.'));
    assert.ok(!readFileSync(join(root, 'AGENTS.md'), 'utf8').includes('saguri:start'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('local install leaves git status clean and uninstall restores the exclude file', () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-install-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  try {
    git('init', '-q');
    writeFileSync(join(root, 'AGENTS.md'), 'Shared.\n');
    git('add', 'AGENTS.md');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    const exclude = join(root, '.git', 'info', 'exclude'),
      original = readFileSync(exclude, 'utf8');
    install({ root, local: true });
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8'), 'Shared.\n');
    assert.ok(readFileSync(join(root, '.claude', 'settings.local.json'), 'utf8').includes('saguri.mjs'));
    install({ root, local: true });
    assert.equal(readFileSync(exclude, 'utf8').split('# saguri:start').length, 2);
    uninstall(root);
    assert.equal(readFileSync(exclude, 'utf8'), original);
    assert.equal(git('status', '--porcelain', '--ignored'), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('installed hook command names no machine path and replaces an absolute one', () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-install-'));
  try {
    const legacy = `node ${JSON.stringify(join(root, '.saguri', 'hook.mjs'))}`;
    mkdirSync(join(root, '.saguri'));
    writeFileSync(
      join(root, '.saguri', 'install.json'),
      JSON.stringify({ files: [], hookCommand: legacy, hookEvents: ['UserPromptSubmit'] }),
    );
    mkdirSync(join(root, '.claude'));
    writeFileSync(
      join(root, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: legacy }] }] } }),
    );
    install({ root });
    const text = readFileSync(join(root, '.claude', 'settings.json'), 'utf8');
    assert.ok(!text.includes(root));
    const commands = JSON.parse(text).hooks.UserPromptSubmit.flatMap(
      (entry: { hooks: { command: string }[] }) => entry.hooks.map((hook) => hook.command),
    );
    assert.deepEqual(commands, ['node "$CLAUDE_PROJECT_DIR/.claude/hooks/saguri.mjs"']);
    assert.ok(readFileSync(join(root, '.claude', 'hooks', 'saguri.mjs'), 'utf8').includes('structural'));
    uninstall(root);
    assert.equal(
      JSON.parse(readFileSync(join(root, '.claude', 'settings.json'), 'utf8')).hooks?.UserPromptSubmit,
      undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('concurrent index lock fails with the distinct lock error', () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-lock-'));
  try {
    const release = acquireIndexLock(root);
    assert.throws(() => acquireIndexLock(root), IndexLocked);
    release();
    acquireIndexLock(root)();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('pagination emits stable cursors and rejects them after results change', () => {
  const items = Array.from({ length: 30 }, (_, id) => ({
    id,
    path: 'app.ts',
    qname: `function_${id}`,
    summary: 'x'.repeat(80),
  }));
  const first = JSON.parse(formatResult(items, { json: true, budget: 200 }).text);
  assert.ok(first.truncated);
  assert.ok(first.cursor);
  const next = JSON.parse(formatResult(items, { json: true, budget: 200, cursor: first.cursor }).text);
  assert.ok(next.items[0].id > first.items[0].id);
  assert.throws(() => formatResult([...items, { id: 99 }], { json: true, cursor: first.cursor }));
});
test('flow families sharing members have distinct deterministic IDs', () => {
  const db = GraphDb.open({ path: ':memory:' });
  try {
    db.db.run(
      "INSERT INTO files(id,path,lang,content_hash,size,indexed_at) VALUES(1,'app.ts','synthetic','h',0,0)",
    );
    db.db.run(
      "INSERT INTO symbols(id,file_id,kind,name,qname,lang,line_start,line_end,col_start,col_end,off_start,off_end) VALUES('s1',1,'function','f','f','synthetic',1,1,0,0,0,0)",
    );
    for (const [id, kind] of [
      ['flow1', 'rest'],
      ['flow2', 'cron'],
    ]) {
      db.db.run('INSERT INTO flows VALUES(?,?,?,?)', [id!, 's1', kind!, 'h']);
      db.db.run('INSERT INTO flow_steps VALUES(?,?,?,?)', [id!, 's1', 0, 1]);
    }
    clusterGraph(db);
    const first = clusters(db);
    assert.equal(first.filter((cluster) => cluster.kind === 'family').length, 2);
    clusterGraph(db);
    assert.deepEqual(clusters(db), first);
  } finally {
    db.close();
  }
});
test('benchmark refuses claims on incomplete data and grades lexical controls separately', async () => {
  const { evaluate } = await import('../../../scripts/agent-benchmark.ts');
  const tasks = [
    { id: 'task1', kind: 'structural' as const, repo: 'demo', prompt: 'callers?', answer: ['expected'] },
    { id: 'task2', kind: 'lexical' as const, repo: 'demo', prompt: 'literal?', answer: ['value'] },
  ];
  const run = {
    task: 'task1',
    arm: 'skill-hook',
    repeat: 1,
    answer: 'incorrect',
    cost: 0.1,
    tokens: { input: 10, cache_write: 2, cache_read: 3, output: 4 },
    turns: 1,
    tool_calls: 1,
    file_reads: 0,
    seconds: 1,
    tool_used: true,
  };
  const report = evaluate(tasks, [run], 20);
  assert.equal(report.status, 'incomplete');
  assert.equal(report.arms['structural:skill-hook'].correct, 0);
  assert.equal(report.arms['lexical:skill-hook'].runs, 0);
  assert.ok(report.claim.startsWith('No cost-reduction'));
  assert.throws(() => evaluate(tasks, [run, run]));
});
test('families ignore flows without first-party steps and never match on entry kind or effects alone', () => {
  const db = GraphDb.open({ path: ':memory:' });
  try {
    db.db.run(
      "INSERT INTO files(id,path,lang,content_hash,size,indexed_at,provenance) VALUES(1,'app.ts','synthetic','h',0,0,'first_party'),(2,'vendor/lib.ts','synthetic','h',0,0,'third_party')",
    );
    for (const [id, file] of [
      ['a', 1],
      ['b', 1],
      ['v1', 2],
      ['v2', 2],
    ] as const)
      db.db.run(
        "INSERT INTO symbols(id,file_id,kind,name,qname,lang,line_start,line_end,col_start,col_end,off_start,off_end) VALUES(?,?,'function',?,?,'synthetic',1,1,0,0,0,0)",
        [id, file, id, id],
      );
    for (const [flow, symbol] of [
      ['fa', 'a'],
      ['fb', 'b'],
      ['fv1', 'v1'],
      ['fv2', 'v2'],
    ] as const) {
      db.db.run('INSERT INTO flows VALUES(?,?,?,?)', [flow, symbol, 'rest', 'h']);
      db.db.run('INSERT INTO flow_steps VALUES(?,?,?,?)', [flow, symbol, 0, 1]);
    }
    clusterGraph(db);
    const families = clusters(db).filter((cluster) => cluster.kind === 'family');
    assert.equal(families.length, 2);
  } finally {
    db.close();
  }
});
