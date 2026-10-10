import { readFile, writeFile } from 'node:fs/promises';
/**
 * Enforce the pack seam.
 *
 * Prototype's core is genuinely free of framework name strings -- and WordPress
 * vocabulary still reached its shared DTO package (`hook_type: 'filter'|'action'`),
 * its call-graph traversal, its analysis weights, and its visualizer's colour
 * table. Good intentions did not hold the line. This check does.
 *
 * Two rules:
 *   1. No framework or language vocabulary in core packages.
 *   2. Core may reference a pack only from the registry's `packs.ts`.
 *
 * Run in CI and locally via `bun run scripts/check-pack-isolation.ts`.
 */
import { glob } from 'node:fs/promises';

const CORE_GLOB = 'packages/*/src/**/*.ts';

/**
 * Framework and library names that must never appear in core.
 *
 * Matched on word boundaries: substring matching produced a false positive on
 * `<!doctype html>` for Frappe's `doctype`.
 */
const FORBIDDEN = [
  'wordpress', 'wp:', 'wp_', 'add_action', 'add_filter', 'do_action', 'apply_filters',
  'shortcode', 'wpdb', 'post_type', 'taxonomy',
  'frappe', 'doctype', 'doc_events', 'hooks.py', 'whitelist',
  'laravel', 'symfony', 'django', 'flask', 'rails',
  'react', 'nextjs', 'next.js', 'vue', 'angular', 'express',
];

/** Literal phrases that contain a forbidden term but are not framework references. */
const BENIGN = ['<!doctype html>'];

/** Files permitted to name a pack, because wiring has to live somewhere. */
const ALLOWLIST = new Set([
  'packages/registry/src/packs.ts',
]);

interface Violation {
  file: string;
  line: number;
  text: string;
  rule: string;
}

const violations: Violation[] = [];

for await (const file of glob(CORE_GLOB, { cwd: '.' })) {
  const normalized = file.replaceAll('\\', '/');
  if (ALLOWLIST.has(normalized)) continue;
  // Tests legitimately use framework names as *data* -- asserting that a
  // WordPress action and a JS event of the same name get distinct ids is
  // exactly the regression worth pinning. The rule is about production code.
  if (normalized.endsWith('.test.ts')) continue;

  const source = await readFile(file, 'utf8');
  const lines = source.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    // Comments explain *why* core stays clean and legitimately name frameworks.
    // `--` covers SQL comments inside the schema's template literals.
    const trimmed = raw.trimStart();
    if (
      trimmed.startsWith('*') ||
      trimmed.startsWith('//') ||
      trimmed.startsWith('/*') ||
      trimmed.startsWith('--')
    ) {
      continue;
    }

    let haystack = raw.toLowerCase();
    for (const phrase of BENIGN) haystack = haystack.replaceAll(phrase, '');

    for (const term of FORBIDDEN) {
      // \b does not fire next to `_`, so terms like `wp_` and `doc_events`
      // are matched as plain substrings; the rest use word boundaries.
      const pattern = /[^a-z0-9]/.test(term)
        ? new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        : new RegExp(`\\b${term}\\b`);
      if (pattern.test(haystack)) {
        violations.push({ file: normalized, line: i + 1, text: raw.trim(), rule: `forbidden term "${term}"` });
      }
    }
    if (/from\s+['"](\.\.\/)*packs\//.test(raw) || /require\(['"].*\/packs\//.test(raw)) {
      violations.push({ file: normalized, line: i + 1, text: raw.trim(), rule: 'core imports a pack directly' });
    }
    if (/^packages\/(core|parse|indexer|resolve|query|engine|flow|tools)\//.test(normalized) &&
        /(?:@saguri\/consumer\b|(?:\.\.\/)+consumer\/)/.test(raw)) {
      violations.push({ file: normalized, line: i + 1, text: raw.trim(), rule: 'code graph depends on Consumer integration' });
    }
  }
}

if (violations.length > 0) {
  process.stderr.write(`pack isolation violated (${violations.length}):\n\n`);
  for (const v of violations) {
    process.stderr.write(`  ${v.file}:${v.line}  ${v.rule}\n    ${v.text}\n`);
  }
  process.stderr.write('\nFramework knowledge belongs in packs/, not packages/.\n');
  process.exit(1);
}

process.stdout.write('pack isolation ok\n');
