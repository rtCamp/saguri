import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileContentHash } from '@saguri/core';
import type { Registry } from '@saguri/registry';
import { PROVENANCES, type Provenance, type ProvenanceRule } from '@saguri/registry';

/**
 * Which code in the tree is not this repository's own.
 *
 * A WordPress plugin ships jQuery, d3 and Swiper under `assets/src/libs/`; a
 * Composer project ships everything under `vendor/`; WordPress core itself
 * vendors SimplePie, Requests, PHPMailer and sodium_compat inside `wp-includes`.
 * All of it is source, all of it indexes, and none of it is the code anyone asked
 * about -- so "who calls this" needs to know which side of the line an answer
 * came from.
 *
 * The generic rules live here because they are about packaging conventions rather
 * than about any framework. Framework-specific ones come from the packs, which is
 * the only place that can know `wp-includes/blocks` is WordPress's own and
 * `wp-includes/Requests` is not.
 *
 * Later rules win, so a caller may state a broad rule and then its exceptions.
 */
const GENERIC: readonly ProvenanceRule[] = [
  // Test suites. The repository's own, but not the code a question is about:
  // left first-party they crowd briefs, clusters and framework facts (a test that
  // registers a fixture entity is not the product registering one). Listed
  // first so a vendored library's tests below stay third-party, and so pack
  // rules (generated build output) and checked-in rules override them.
  { pattern: '**/tests/**', provenance: 'test' },
  { pattern: '**/test/**', provenance: 'test' },
  { pattern: '**/Tests/**', provenance: 'test', why: 'PSR-4 test namespaces' },
  { pattern: '**/Test/**', provenance: 'test' },
  { pattern: '**/__tests__/**', provenance: 'test' },
  { pattern: '**/__mocks__/**', provenance: 'test' },
  { pattern: '**/spec/**', provenance: 'test' },
  { pattern: '**/*Test.php', provenance: 'test', why: 'PHPUnit naming' },
  { pattern: '**/*.test.*', provenance: 'test', why: 'Jest, Vitest, node:test naming' },
  { pattern: '**/*.spec.*', provenance: 'test', why: 'Jasmine, Mocha, Playwright naming' },
  { pattern: '**/test_*.py', provenance: 'test', why: 'pytest and unittest discovery' },
  { pattern: '**/*_test.py', provenance: 'test', why: 'pytest discovery' },
  { pattern: '**/conftest.py', provenance: 'test', why: 'pytest fixtures' },
  { pattern: '**/tests.py', provenance: 'test', why: 'one test module per app' },
  { pattern: '**/test.py', provenance: 'test' },
  // Installed dependencies. Never walked by discovery either, so these are
  // belt-and-braces: what matters in practice are the rules below, for libraries
  // committed *outside* an installer's directory -- which is where every
  // WordPress plugin puts jQuery and where WordPress core puts SimplePie.
  { pattern: '**/vendor/**', provenance: 'third_party', why: 'Composer installs here' },
  { pattern: '**/node_modules/**', provenance: 'third_party', why: 'npm installs here' },
  { pattern: '**/bower_components/**', provenance: 'third_party', why: 'Bower installed here' },
  { pattern: '**/third-party/**', provenance: 'third_party' },
  { pattern: '**/third_party/**', provenance: 'third_party' },
  { pattern: '**/3rdparty/**', provenance: 'third_party' },
  { pattern: '**/site-packages/**', provenance: 'third_party', why: 'pip installs here' },
  // Directory names that are a convention for "someone else wrote this". `lib`
  // is deliberately absent: it is just as often a project's own code.
  { pattern: '**/libs/**', provenance: 'third_party' },
  { pattern: '**/external/**', provenance: 'third_party' },
];

export type { Provenance } from '@saguri/registry';

/**
 * A classifier for one repository.
 *
 * Compiled once per index rather than per file: the pattern list is small, but
 * the file list is not.
 */
export function provenanceClassifier(
  packRules: readonly ProvenanceRule[] = [],
): (path: string) => Provenance {
  const classify = indexingClassifier(packRules);
  return (path) => classify(path).provenance;
}

/** One winning rule controls ownership and indexing, including omitted flags. */
export function indexingClassifier(packRules: readonly ProvenanceRule[] = []): (path: string) => {
  provenance: Provenance;
  index: boolean;
  pattern: string | null;
} {
  const rules = [...GENERIC, ...packRules].map((rule) => ({
    test: globToRegExp(rule.pattern),
    provenance: rule.provenance,
    index: rule.index !== false,
    pattern: rule.pattern,
  }));

  return (path) => {
    let answer: { provenance: Provenance; index: boolean; pattern: string | null } = {
      provenance: 'first_party',
      index: true,
      pattern: null,
    };
    // Last match wins, so an exception written after a broad rule overrides it.
    for (const rule of rules)
      if (rule.test.test(path))
        answer = { provenance: rule.provenance, index: rule.index, pattern: rule.pattern };
    return answer;
  };
}

/** `*` within a segment, `**` across them -- the same shape fileReaders use. */
function globToRegExp(pattern: string): RegExp {
  // `?` is a literal, never a regex quantifier.
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const body = escaped
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*');
  return new RegExp(`^${body}$`);
}

/** Ordered rules from the checked-in ownership config, followed by caller overrides. */
export function effectiveProvenanceRules(
  root: string,
  registry: Registry,
  overrides: readonly ProvenanceRule[] = [],
): readonly ProvenanceRule[] {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(join(root, '.saguri.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error(`.saguri.json: ${(error as Error).message}`);
  }
  if (config !== undefined && (!config || typeof config !== 'object' || Array.isArray(config)))
    throw new Error('.saguri.json must contain an object');
  const configured = (config as { provenance?: unknown } | undefined)?.provenance;
  const rules = configured === undefined ? [] : configured;
  const validate = (value: unknown): readonly ProvenanceRule[] => {
    if (!Array.isArray(value)) throw new Error('provenance must be an ordered array of rules');
    for (const rule of value) {
      if (
        !rule ||
        typeof rule.pattern !== 'string' ||
        !rule.pattern ||
        rule.pattern.startsWith('/') ||
        rule.pattern.includes('\\') ||
        rule.pattern.split('/').includes('..') ||
        !PROVENANCES.includes(rule.provenance) ||
        (rule.why !== undefined && typeof rule.why !== 'string') ||
        (rule.index !== undefined && typeof rule.index !== 'boolean')
      ) {
        throw new Error(
          'invalid provenance rule: expected a relative glob, valid provenance and optional boolean index',
        );
      }
    }
    return value;
  };
  return [...registry.provenanceRules(root), ...validate(rules), ...validate(overrides)];
}
export function provenanceSignature(
  root: string,
  registry: Registry,
  overrides: readonly ProvenanceRule[] = [],
): string {
  return provenanceRulesSignature(effectiveProvenanceRules(root, registry, overrides));
}

/**
 * How globToRegExp reads a pattern. Bump it whenever the same rule text starts
 * matching different paths, so stores stamped under the old reading reclassify
 * once instead of reporting stale provenance as fresh.
 *
 * 2: `?` is a literal character (it was a regex quantifier).
 */
const GLOB_SEMANTICS = 2;

/** Hash the already-read effective rules so a config edit cannot split classification and stamp. */
export function provenanceRulesSignature(rules: readonly ProvenanceRule[]): string {
  return fileContentHash(JSON.stringify({ glob: GLOB_SEMANTICS, rules: [...GENERIC, ...rules] }));
}

/** The signature stores written before GLOB_SEMANTICS existed carry; for tests of the upgrade. */
export function legacyProvenanceRulesSignature(rules: readonly ProvenanceRule[]): string {
  return fileContentHash(JSON.stringify([...GENERIC, ...rules]));
}
