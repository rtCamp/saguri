import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

export const ARMS = ['no-tool', 'grep-only', 'skill', 'skill-hook', 'competitor'] as const;
interface Task {
  id: string;
  kind: 'structural' | 'lexical';
  repo: string;
  prompt: string;
  answer: string[];
}
interface Run {
  task: string;
  arm: string;
  repeat: number;
  answer: string;
  cost: number;
  tokens: { input: number; cache_write: number; cache_read: number; output: number };
  turns: number;
  tool_calls: number;
  file_reads: number;
  seconds: number;
  tool_used: boolean;
}
function validate(run: Run): void {
  if (
    !ARMS.includes(run.arm as any) ||
    !Number.isInteger(run.repeat) ||
    run.repeat < 1 ||
    !Number.isFinite(run.cost) ||
    run.cost < 0 ||
    typeof run.answer !== 'string'
  )
    throw new Error('invalid benchmark run');
  for (const type of ['input', 'cache_write', 'cache_read', 'output'] as const)
    if (!Number.isFinite(run.tokens?.[type]) || run.tokens[type] < 0)
      throw new Error(`missing token count: ${type}`);
}
type GradedRun = Run & { correct: boolean };
type Pair = readonly [baseline: GradedRun, run: GradedRun];

function summarise(group: readonly GradedRun[]) {
  const correct = group.filter((run) => run.correct).length;
  return {
    runs: group.length,
    correct,
    cost: group.reduce((sum, run) => sum + run.cost, 0),
    cost_per_correct: correct ? group.reduce((sum, run) => sum + run.cost, 0) / correct : null,
    tokens: Object.fromEntries(
      ['input', 'cache_write', 'cache_read', 'output'].map((type) => [
        type,
        group.reduce((sum, run) => sum + run.tokens[type as keyof Run['tokens']], 0),
      ]),
    ),
    tool_use_rate: group.length ? group.filter((run) => run.tool_used).length / group.length : null,
  };
}

/** How one arm compares with the baseline, with a bootstrapped interval for its cost. */
function compare(paired: readonly Pair[], iterations: number) {
  const ratio = (sample: readonly Pair[]) => {
    const metric = (index: 0 | 1) => {
      const correct = sample.filter((pair) => pair[index].correct).length;
      return correct ? sample.reduce((sum, pair) => sum + pair[index].cost, 0) / correct : Infinity;
    };
    return metric(1) - metric(0);
  };
  let seed = 1789;
  const rng = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  // Resample task blocks, preserving all paired repetitions within a task.
  const blocks = new Map<string, Pair[]>();
  for (const pair of paired) blocks.set(pair[0].task, [...(blocks.get(pair[0].task) ?? []), pair]);
  const taskIds = [...blocks.keys()].sort();
  const samples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const sample: Pair[] = [];
    for (let j = 0; j < taskIds.length; j++)
      sample.push(...blocks.get(taskIds[Math.floor(rng() * taskIds.length)]!)!);
    samples.push(ratio(sample));
  }
  samples.sort((a, b) => a - b);
  return {
    paired_runs: paired.length,
    cost_per_correct_delta: ratio(paired),
    ci95: [samples[Math.floor(iterations * 0.025)], samples[Math.floor(iterations * 0.975)]],
    correctness_delta:
      paired.reduce((sum, pair) => sum + Number(pair[1].correct) - Number(pair[0].correct), 0) /
      paired.length,
  };
}

export function evaluate(tasks: Task[], runs: Run[], iterations = 2000) {
  const byTask = new Map(tasks.map((task) => [task.id, task]));
  for (const run of runs) {
    validate(run);
    if (!byTask.has(run.task)) throw new Error(`unknown task ${run.task}`);
  }
  const graded = runs.map((run) => ({
    ...run,
    correct: byTask
      .get(run.task)!
      .answer.every((part) => run.answer.toLowerCase().includes(part.toLowerCase())),
  }));
  const key = (run: Run) => `${run.task}:${run.repeat}`;
  const seen = new Set<string>();
  for (const run of runs) {
    const unique = `${run.arm}:${key(run)}`;
    if (seen.has(unique)) throw new Error(`duplicate run ${unique}`);
    seen.add(unique);
  }
  const report: any = {
    status: 'incomplete',
    claim: 'No cost-reduction claim until complete paired runs show lower cost without correctness loss.',
    arms: {},
    comparisons: [],
  };
  for (const kind of ['structural', 'lexical']) {
    const subset = graded.filter((run) => byTask.get(run.task)!.kind === kind);
    const groups = new Map(ARMS.map((arm) => [arm, subset.filter((run) => run.arm === arm)]));
    for (const [arm, group] of groups) {
      report.arms[`${kind}:${arm}`] = summarise(group);
    }
    const baseline = new Map(groups.get('no-tool')!.map((run) => [key(run), run]));
    for (const arm of ARMS.slice(1)) {
      const paired = groups.get(arm)!.flatMap((run) => {
        const base = baseline.get(key(run));
        return base ? [[base, run] as const] : [];
      });
      if (!paired.length) continue;
      report.comparisons.push({ kind, arm, ...compare(paired, iterations) });
    }
  }
  const complete =
    tasks.length > 0 &&
    tasks.every((task) =>
      ARMS.every((arm) =>
        Array.from({ length: 5 }, (_, index) => index + 1).every((repeat) =>
          runs.some((run) => run.task === task.id && run.arm === arm && run.repeat === repeat),
        ),
      ),
    );
  report.status = complete ? 'complete' : 'incomplete';
  report.missing_runs = tasks.length * ARMS.length * 5 - runs.filter((run) => run.repeat <= 5).length;
  if (
    complete &&
    tasks.filter((task) => task.kind === 'structural').length >= 20 &&
    tasks.some((task) => task.kind === 'lexical')
  ) {
    const comparison = report.comparisons.find(
      (item: any) => item.kind === 'structural' && item.arm === 'skill-hook',
    );
    if (comparison?.ci95[1] < 0 && comparison.correctness_delta >= 0)
      report.claim =
        'Lower cost per correct structural answer observed for skill-hook in this benchmark only; see lexical controls.';
  }
  return report;
}
if (import.meta.main) {
  const args = process.argv.slice(2);
  const tasksPath = args[0],
    runsPath = args[1],
    output = args[2] ?? 'results.json';
  if (!tasksPath || !runsPath)
    throw new Error(
      'usage: node scripts/agent-benchmark.ts tasks.json runs.ndjson [results.json] [--runner executable]',
    );
  const tasks: Task[] = JSON.parse(readFileSync(tasksPath, 'utf8'));
  const runnerAt = args.indexOf('--runner');
  if (runnerAt >= 0) {
    const runner = args[runnerAt + 1];
    if (!runner) throw new Error('--runner requires an executable');
    const lines = [];
    for (const task of tasks)
      for (const arm of ARMS)
        for (let repeat = 1; repeat <= 5; repeat++) {
          const result = spawnSync(runner, [], {
            input: JSON.stringify({ task, arm, repeat }),
            encoding: 'utf8',
          });
          if (result.status !== 0) throw new Error(`runner failed: ${result.stderr}`);
          const run = JSON.parse(result.stdout);
          validate(run);
          lines.push(JSON.stringify(run));
          writeFileSync(runsPath, lines.join('\n') + '\n');
        }
  }
  const runs: Run[] = readFileSync(runsPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const report = evaluate(tasks, runs);
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ status: report.status, missing_runs: report.missing_runs, output }));
}
