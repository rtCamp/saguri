import { closeSync, openSync, readSync } from 'node:fs';
import { join, matchesGlob } from 'node:path';
import { fileContentHash } from '@saguri/core';
import type { Provenance, ProvenanceRule, Registry } from '@saguri/registry';
import { discover } from './discovery.ts';
import { indexingClassifier } from './provenance.ts';

export interface SkippedFile {
  path: string;
  provenance: Provenance;
  pattern: string;
}
export interface SkippedByRule {
  files: number;
  by_pattern: Record<string, number>;
}

/** Keep discovery/inventory separate from the files that supply graph facts. */
export function discoverIndexInputs(root: string, registry: Registry, rules: readonly ProvenanceRule[]) {
  // A rule that explicitly asks for indexing may name a directory discovery
  // otherwise never walks (`vendor/acme/**`); pass those through.
  const include = rules.filter((rule) => rule.index === true).map((rule) => rule.pattern);
  const found = discover({
    root,
    extensions: registry.extensions(),
    extraPatterns: registry.fileReaderPatterns(),
    include,
  });
  const classify = indexingClassifier(rules);
  const skipped: SkippedFile[] = [];
  const counts = new Map<string, number>();
  const keep = (path: string) => {
    const rule = classify(path);
    if (rule.index) return true;
    const pattern = rule.pattern!;
    skipped.push({ path, provenance: rule.provenance, pattern });
    counts.set(pattern, (counts.get(pattern) ?? 0) + 1);
    return false;
  };
  const paths = found.paths.filter(keep);
  const auxiliary = found.auxiliary.filter(keep);
  skipped.sort((a, b) => a.path.localeCompare(b.path));
  const inventoryPatterns = registry.inventoryReaderPatterns();
  const headers = skipped
    .filter((file) => inventoryPatterns.some((pattern) => matchesGlob(file.path, pattern)))
    .map((file) => {
      try {
        return [file.path, fileContentHash(readInventoryHeader(root, file.path))];
      } catch {
        return [file.path, null];
      }
    });
  return {
    ...found,
    paths,
    auxiliary,
    discovered: found.paths.length,
    skipped,
    skipped_by_rule: {
      files: skipped.length,
      by_pattern: Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b))),
    } as SkippedByRule,
    skippedSignature: fileContentHash(JSON.stringify({ skipped, headers })),
  };
}

/** Bound reads even when a header shares a file with a large bundled plugin. */
export function readInventoryHeader(root: string, path: string): string {
  const fd = openSync(join(root, path), 'r');
  try {
    const buffer = Buffer.alloc(8192);
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
  } finally {
    closeSync(fd);
  }
}
