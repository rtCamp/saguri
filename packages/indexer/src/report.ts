import type { ResolutionChanges } from './impact.ts';
import type { Provenance } from './provenance.ts';
import type { SkippedByRule } from './selection.ts';
import type { WriteStats } from './writer.ts';

export interface IndexReport {
  root: string;
  discovered: number;
  skipped_by_rule: SkippedByRule;
  /** Discovery or inventory headers changed outside the indexed graph. */
  inventoryChanged: boolean;
  parsed: number;
  unchanged: number;
  removed: number;
  /** Non-source files recorded for framework packs to read. */
  auxiliary: number;
  /** Machine-generated files recorded but not parsed, with their paths. */
  generated: string[];
  /** How many files of each provenance the tree holds. */
  provenance: Record<Provenance, number>;
  failed: { path: string; error: string }[];
  withSyntaxErrors: number;
  stats: WriteStats;
  seconds: number;
  truncated: boolean;
  /** Paths reparsed or removed this run -- the input to incremental relink. */
  changedPaths: string[];
  /** True when everything was reparsed because the extractors changed. */
  extractorsChanged: boolean;
  stamp: string;
  cacheHits: number;
  parseWorkers: number;
  added: number;
  changed: number;
  flaggedSecrets: string[];
  timings: Record<string, number>;
  resolutionChanges?: ResolutionChanges;
  removedSymbols?: string[];
}

type KnownAtStart = Pick<
  IndexReport,
  | 'root'
  | 'discovered'
  | 'skipped_by_rule'
  | 'inventoryChanged'
  | 'extractorsChanged'
  | 'stamp'
  | 'parseWorkers'
  | 'truncated'
>;

/** A report with nothing counted yet. */
export function startReport(known: KnownAtStart): IndexReport {
  return {
    ...known,
    parsed: 0,
    unchanged: 0,
    removed: 0,
    generated: [],
    provenance: { first_party: 0, third_party: 0, platform: 0, generated: 0, test: 0 },
    cacheHits: 0,
    added: 0,
    changed: 0,
    flaggedSecrets: [],
    timings: {},
    auxiliary: 0,
    failed: [],
    withSyntaxErrors: 0,
    stats: {
      files: 0,
      scopes: 0,
      symbols: 0,
      bindings: 0,
      refs: 0,
      duplicateQnames: 0,
      crossFileCollisions: 0,
    },
    seconds: 0,
    changedPaths: [],
  };
}
