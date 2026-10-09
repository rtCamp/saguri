import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
/**
 * Index a synthetic tree at several sizes and watch peak memory.
 *
 *   bun run scripts/scale.ts                     # 4k, 12k, 40k files
 *   bun run scripts/scale.ts --files 4000,40000
 *   bun run scripts/scale.ts --keep              # leave the tree on disk
 *   bun run scripts/scale.ts --files 3000 --phases   # which pass costs what
 *
 * The whole argument for resolving in SQL rather than in a graph held in memory
 * is that peak RSS stays bounded as the repository grows. That is a claim about
 * shape, not about one number, so this runs a sweep and prints the growth ratio:
 * ten times the code should not be ten times the memory.
 *
 * Real repositories are the accuracy measurement -- see `score-labels.ts`. This
 * is the one property no real repository to hand is large enough to test, which
 * is why the tree is generated. It is a measurement rather than a gate, like the
 * WordPress sample: CI stays at a few seconds.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';

const args = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
const sizes = (flag('files') ?? '4000,12000,40000')
  .split(',')
  .map((n) => Number(n.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);
const keep = args.includes('--keep');
const wantPhases = args.includes('--phases');

/**
 * A file that gives resolution real work: a class of its own, a `use` of two
 * neighbours, calls that cross files, and calls that go nowhere. Names are
 * unique per module so the tree does not collapse into one ambiguous name --
 * that would measure the candidate-list path rather than the whole ladder.
 */
function phpModule(i: number, total: number): string {
  const a = (i + 1) % total;
  const b = (i + 7) % total;
  const body = Array.from({ length: 6 }, (_, k) => `
    /** @return Model${a} */
    public function step${k}(Model${b} $dep, $count)
    {
        $near = $dep->value${k % 4}();
        $far = $this->helper->render${k}($near, $count);
        return sprintf('%s', strlen($far));
    }`).join('\n');

  return `<?php
namespace Generated\\Mod${i};

use Generated\\Mod${a}\\Model${a};
use Generated\\Mod${b}\\Model${b};

class Model${i} extends Base${i}
{
    /** @var Helper${i} */
    private $helper;

    public function __construct()
    {
        $this->helper = new Helper${i}();
    }
${body}

    public function value0() { return 0; }
    public function value1() { return 1; }
    public function value2() { return 2; }
    public function value3() { return 3; }
}

class Base${i}
{
    public function inherited${i}() { return new Model${a}(); }
}

class Helper${i}
{
    public function render0($x, $y) { return $x; }
    public function render1($x, $y) { return $y; }
    public function render2($x, $y) { return $x; }
    public function render3($x, $y) { return $y; }
    public function render4($x, $y) { return $x; }
    public function render5($x, $y) { return $y; }
}
`;
}

/** The same shape in TypeScript, so the sweep exercises more than one pack. */
function tsModule(i: number, total: number): string {
  const a = (i + 1) % total;
  const methods = Array.from({ length: 6 }, (_, k) => `
  step${k}(dep: Widget${a}, count: number): number {
    const near = dep.value${k % 4}();
    return this.helper.render${k}(near, count);
  }`).join('\n');

  return `import { Widget${a} } from '../mod${a}/widget.ts';

class Helper${i} {
  render0(x: number, y: number) { return x; }
  render1(x: number, y: number) { return y; }
  render2(x: number, y: number) { return x; }
  render3(x: number, y: number) { return y; }
  render4(x: number, y: number) { return x; }
  render5(x: number, y: number) { return y; }
}

export class Widget${i} {
  private helper = new Helper${i}();
${methods}

  value0() { return 0; }
  value1() { return 1; }
  value2() { return 2; }
  value3() { return 3; }
}
`;
}

function generate(fileCount: number): { root: string; lines: number } {
  const root = mkdtempSync(join(tmpdir(), 'sgr-scale-'));
  const modules = Math.max(1, Math.floor(fileCount / 2));
  let lines = 0;
  for (let i = 0; i < modules; i++) {
    const dir = join(root, `src`, `mod${i}`);
    mkdirSync(dir, { recursive: true });
    const php = phpModule(i, modules);
    const ts = tsModule(i, modules);
    writeFileSync(join(dir, `model.php`), php);
    writeFileSync(join(dir, `widget.ts`), ts);
    lines += php.split('\n').length + ts.split('\n').length;
  }
  return { root, lines };
}

/**
 * Peak RSS of a child, watched from the parent with `ps`.
 *
 * Two earlier attempts at this were wrong, in ways worth keeping written down.
 * Polling `process.memoryUsage.rss()` on a timer inside the measured process
 * reported memory *falling* as the tree grew -- 359 MB at 1,000 files down to
 * 117 MB at 9,000 -- because indexing and resolving are synchronous and the
 * event loop almost never ran the timer. Switching to `process.resourceUsage()`
 * fixed the sampling and introduced a unit bug: `maxRSS` came back in bytes on
 * some runs and kilobytes on others, so the same tree printed 345 MB once and
 * 0 MB the next time.
 *
 * An outside observer settles both. The parent is idle while the child works, so
 * its timer actually fires, and `ps -o rss=` is documented in kilobytes.
 */
function watchProcess(pid: number): { peak: () => number; stop: () => void } {
  let peakKb = 0;
  const sample = () => {
    try {
      const out = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)]).stdout.toString().trim();
      const kb = Number(out);
      if (Number.isFinite(kb) && kb > peakKb) peakKb = kb;
    } catch {
      // The child exited between the check and the sample; the peak still stands.
    }
  };
  sample();
  const timer = setInterval(sample, 100);
  return { peak: () => peakKb * 1024, stop: () => clearInterval(timer) };
}

const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
const num = (n: number) => n.toLocaleString('en-US');

interface Run {
  files: number;
  lines: number;
  symbols: number;
  refs: number;
  resolved: number;
  peak?: number;
  indexSeconds: number;
  resolveSeconds: number;
}

/** One size, measured in this process. The sweep spawns one of these per size. */
async function measure(fileCount: number): Promise<Run> {
  const { root, lines } = generate(fileCount);
  try {
    const db = GraphDb.open({ path: join(root, 'graph.sqlite'), root });
    const registry = buildRegistry();

    const indexStarted = performance.now();
    const report = await index({ root, db, registry });
    const indexSeconds = (performance.now() - indexStarted) / 1000;

    // `--phases` attributes the resolve to its passes. A sweep tells you the
    // curve is bending; this tells you which pass is bending it, which is how
    // the `type names` pass was found spending 68s of a 69s resolve.
    // `onProgress(phase)` fires when a phase *starts*, so the elapsed time it
    // carries belongs to the phase that just ended, not the one being announced.
    // Attributing it to the new label shifts every number by one pass -- which
    // is how 290s got pinned on `type names`, a pass that had nothing to do.
    const phases = new Map<string, number>();
    let current = '(before first phase)';
    let mark = performance.now();
    const resolveStarted = performance.now();
    resolve({
      db,
      interop: registry.languageInterop(),
      globals: registry.runtimeGlobals(),
      builtins: registry.languageVocabulary(),
      moduleMap: await registry.moduleMap(root),
      ...(wantPhases
        ? {
            onProgress: (phase: string) => {
              const now = performance.now();
              phases.set(current, (phases.get(current) ?? 0) + (now - mark));
              current = phase;
              mark = now;
            },
          }
        : {}),
    });
    const resolveSeconds = (performance.now() - resolveStarted) / 1000;
    if (wantPhases) {
      phases.set(current, (phases.get(current) ?? 0) + (performance.now() - mark));
      const worst = [...phases].sort((a, b) => b[1] - a[1]).slice(0, 6);
      for (const [phase, ms] of worst) {
        console.error(`    ${(ms / 1000).toFixed(2).padStart(8)}s  ${phase}`);
      }
    }

    const one = (sql: string) => db.db.query<{ c: number }, []>(sql).get()?.c ?? 0;
    const run: Run = {
      files: report.parsed,
      lines,
      symbols: one(`SELECT count(*) c FROM symbols`),
      refs: one(`SELECT count(*) c FROM refs`),
      resolved: one(`SELECT count(*) c FROM refs WHERE resolved_symbol IS NOT NULL`),
      indexSeconds,
      resolveSeconds,
    };
    db.close();
    return run;
  } finally {
    if (keep) console.error(`  tree kept at ${root}`);
    else rmSync(root, { recursive: true, force: true });
  }
}

const only = flag('one');
if (only !== undefined) {
  // Child mode: one size, one JSON line on stdout.
  process.stdout.write(`${JSON.stringify(await measure(Number(only)))}\n`);
  process.exit(0);
}

const HEADER = '  files      LOC        symbols    refs       resolved   peak RSS   index    resolve';
const row = (r: Run) =>
  `  ${num(r.files).padEnd(10)} ${num(r.lines).padEnd(10)} ${num(r.symbols).padEnd(10)} ` +
  `${num(r.refs).padEnd(10)} ${num(r.resolved).padEnd(10)} ${mb(r.peak ?? 0).padEnd(10)} ` +
  `${r.indexSeconds.toFixed(1).padEnd(8)} ${r.resolveSeconds.toFixed(1)}`;

const runs: Run[] = [];
console.log('');
console.log(HEADER);
for (const fileCount of sizes) {
  process.stderr.write(`  ${num(fileCount)} files...`);
  const child = spawn(process.execPath,
    [fileURLToPath(import.meta.url), '--one', String(fileCount), ...(wantPhases ? ['--phases'] : [])],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
      cwd: process.cwd(),
    },
  );
  const watch = watchProcess(child.pid!);
  let out = '';
  child.stdout!.on('data', (data) => { out += data; });
  const [code] = await once(child, 'exit');
  watch.stop();
  process.stderr.write(`\r\x1b[K`);
  if (code !== 0) {
    console.error(`  ${num(fileCount)} files: exited ${code}`);
    continue;
  }
  const run = { ...(JSON.parse(out.trim()) as Run), peak: watch.peak() };
  runs.push(run);
  // Printed as each size lands: a sweep large enough to be worth running is
  // long enough that a table withheld until the end is a table nobody watches.
  console.log(row(run));
}

const first = runs[0];
const last = runs[runs.length - 1];
if (first && last && runs.length > 1 && first.lines > 0) {
  const ratio = (a: number, b: number) => (b === 0 ? Infinity : a / b);
  console.log('');
  console.log(`  ${ratio(last.lines, first.lines).toFixed(1)}x the code`);
  console.log(
    `  ${ratio(last.peak ?? 0, first.peak ?? 0).toFixed(2)}x the peak RSS   <- the claim: bounded, not proportional`,
  );
  console.log(`  ${ratio(last.indexSeconds, first.indexSeconds).toFixed(1)}x to index`);
  console.log(`  ${ratio(last.resolveSeconds, first.resolveSeconds).toFixed(1)}x to resolve`);
}
console.log('');
