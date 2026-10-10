export interface GraphIndexOptions {
  full?: boolean;
  parallel?: boolean | number;
  canonical?: boolean;
  skipResolve?: boolean;
  skipPasses?: boolean;
  clusters?: boolean;
  clustersOnly?: boolean;
}
