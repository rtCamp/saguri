import { readFile, writeFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';

import { resolve } from './index.ts';
import { explainFailures, scoreResolution, type Label } from './score.ts';

const FIXTURES = join(import.meta.dirname, '..', 'ground-truth', 'fixtures');
const LABELS = join(import.meta.dirname, '..', 'ground-truth', 'labels.json');

async function scoreFixtures(options: { minConfidence?: number } = {}) {
  const labels = JSON.parse(await readFile(LABELS, 'utf8')).labels as Label[];
  const db = GraphDb.open({ path: ':memory:', root: FIXTURES });
  const registry = buildRegistry();
  await index({ root: FIXTURES, db, registry });
  // Mirrors what the CLI does, so the score measures the shipped configuration.
  resolve({
    db,
    interop: registry.languageInterop(),
    globals: registry.runtimeGlobals(),
    builtins: registry.languageVocabulary(),
    moduleMap: await registry.moduleMap(FIXTURES),
  });
  const score = scoreResolution(db, labels, options);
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
    // Baseline: precision 1.00, recall 1.00.
    const { score, labels } = await scoreFixtures();
    expect(score.sites).toHaveLength(labels.length);
    expect(score.precision, explainFailures(score)).toBeGreaterThanOrEqual(1);
    expect(score.recall, explainFailures(score)).toBeGreaterThanOrEqual(1);
  });

  test('it never resolves across an interop-group boundary', async () => {
    // Scored with no threshold, so ambiguous 0.25 guesses count as answers.
    // Before language groups, two of them reached a *Python* symbol from a PHP
    // call site -- the candidate set was every symbol sharing the name.
    const { labels } = await scoreFixtures();
    const strict = await scoreFixtures({ minConfidence: 0 });
    expect(strict.score.counts.wrong, explainFailures(strict.score)).toBe(0);
    expect(labels.length).toBeGreaterThan(0);
  });

  test('languages a pack ships together still resolve into each other', async () => {
    // The other half of the rule: TypeScript reaching a JavaScript symbol must
    // keep working. A strict same-language filter would pass the test above and
    // silently break every mixed .ts/.js repository.
    const { score } = await scoreFixtures();
    const crossLanguage = score.sites.filter((s) => s.at.startsWith('js/typed.ts'));
    expect(crossLanguage).toHaveLength(2);
    expect(
      crossLanguage.filter((s) => s.expect !== null).every((s) => s.outcome === 'correct'),
      explainFailures(score),
    ).toBe(true);
    expect(crossLanguage.find((s) => s.at.endsWith(':run'))?.outcome).toBe('abstained');
  });
});
