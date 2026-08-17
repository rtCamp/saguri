import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { GraphDb } from '@codegraph/core';
import { index } from '@codegraph/indexer';
import { buildRegistry } from '@codegraph/registry/packs';

import { resolve } from './index.ts';
import { explainFailures, scoreResolution, type Label } from './score.ts';

const FIXTURES = join(import.meta.dir, '..', 'ground-truth', 'fixtures');
const LABELS = join(import.meta.dir, '..', 'ground-truth', 'labels.json');

async function scoreFixtures() {
  const labels = (await Bun.file(LABELS).json()).labels as Label[];
  const db = GraphDb.open({ path: ':memory:', root: FIXTURES });
  await index({ root: FIXTURES, db, registry: buildRegistry() });
  resolve({ db });
  const score = scoreResolution(db, labels);
  db.close();
  return { score, labels };
}

describe('resolution ground truth', () => {
  test('every label points at a reference the index actually recorded', async () => {
    // A label that matches nothing is silently excluded from precision and
    // recall, so it would make the score look better by removing itself.
    const { score } = await scoreFixtures();
    const absent = score.sites.filter((s) => s.outcome === 'absent').map((s) => s.at);
    expect(absent).toEqual([]);
  });

  test('it never resolves a reference that has no definition to reach', async () => {
    // Builtins, runtime globals and ambiguous receivers. Guessing here is worse
    // than abstaining: an agent follows a wrong edge and reads the wrong code.
    const { score } = await scoreFixtures();
    expect(score.counts.overreached, explainFailures(score)).toBe(0);
    expect(score.abstention).toBe(1);
  });

  test('precision and recall hold at the measured baseline', async () => {
    // Thresholds, not exact values: they must never regress, and a change that
    // improves them is expected to raise the floor in the same commit.
    // Baseline at the time of writing: precision 1.00, recall 0.80.
    const { score, labels } = await scoreFixtures();
    expect(score.sites).toHaveLength(labels.length);
    expect(score.precision, explainFailures(score)).toBeGreaterThanOrEqual(1);
    expect(score.recall).toBeGreaterThanOrEqual(0.8);
  });

  test('the low-confidence tier does not silently guess across languages', async () => {
    // Scored with no threshold, so the ambiguous 0.25 guesses count as answers.
    // Two of them currently reach a *Python* symbol from a PHP call: `_reflang`
    // exists to prevent exactly this and is never joined against. The bound is
    // a ratchet -- fixing it should drive this to 0, and the floor moves then.
    const { labels } = await scoreFixtures();
    const db = GraphDb.open({ path: ':memory:', root: FIXTURES });
    await index({ root: FIXTURES, db, registry: buildRegistry() });
    resolve({ db });
    const strict = scoreResolution(db, labels, { minConfidence: 0 });
    db.close();
    expect(strict.counts.wrong, explainFailures(strict)).toBeLessThanOrEqual(2);
  });
});
