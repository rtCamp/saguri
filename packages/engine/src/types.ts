import type { ProvenanceRule } from '@saguri/registry';
export interface GraphIndexOptions {
  full?: boolean;
  /** Caller-supplied revision for an archive or another non-Git source. */
  sourceSha?: string;
  provenanceRules?: readonly ProvenanceRule[];
  parallel?: boolean | number;
  canonical?: boolean;
  skipResolve?: boolean;
  skipPasses?: boolean;
  clusters?: boolean;
  clustersOnly?: boolean;
}
