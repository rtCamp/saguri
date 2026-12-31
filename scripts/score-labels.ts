import { readFile, writeFile } from 'node:fs/promises';
/**
 * Score the resolver against a hand-labelled sample of a real repository.
 *
 *   bun run scripts/score-labels.ts <root> <labels.json> [--min 0.5]
 *
 * The fixture tree is scored in CI by score.test.ts. This is for the samples
 * that are too large to keep as fixtures -- WordPress core, Frappe -- where the
 * tree lives outside the repository and the numbers are a measurement rather
 * than a gate.
 */
import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';
import { explainFailures, scoreResolution, type Label } from '../packages/resolve/src/score.ts';

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith('--'));
const [root, labelsPath] = positional;
if (!root || !labelsPath) {
  console.error('usage: bun run scripts/score-labels.ts <root> <labels.json> [--min 0.5]');
  process.exit(1);
}
const minAt = args.indexOf('--min');
const minConfidence = minAt >= 0 ? Number(args[minAt + 1]) : 0.5;

const { labels } = JSON.parse(await readFile(labelsPath, 'utf8')) as { labels: Label[] };

const db = GraphDb.open({ path: ':memory:', root });
const registry = buildRegistry();
await index({ root, db, registry });
resolve({
  db,
  interop: registry.languageInterop(),
  globals: registry.runtimeGlobals(),
  builtins: registry.languageVocabulary(),
  platforms: registry.platforms(),
  moduleMap: await registry.moduleMap(root),
});

const score = scoreResolution(db, labels, { minConfidence });
const pct = (n: number) => (Number.isNaN(n) ? '   n/a' : `${(n * 100).toFixed(1)}%`);

console.log(`\n${labels.length} labelled sites, answers counted at confidence >= ${minConfidence}\n`);
for (const [k, v] of Object.entries(score.counts)) console.log(`  ${k.padEnd(12)} ${String(v).padStart(4)}`);
console.log(`\n  precision  ${pct(score.precision)}   of the answers it gave, how many are right`);
console.log(`  recall     ${pct(score.recall)}   of the answers it owed, how many are right`);
console.log(`  abstention ${pct(score.abstention)}   how often it declines when it should\n`);

if (args.includes('--explain')) console.log(explainFailures(score));
db.close();
if (score.counts.absent > 0 || score.precision < 1 || score.recall < 1 || score.abstention < 1)
  process.exitCode = 1;
