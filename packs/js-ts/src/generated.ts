import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProvenanceRule } from '@saguri/registry';

/** Recognize the default documentation renderer's own emitted assets, rather
 * than excluding handwritten JavaScript merely because it lives under docs. */
export function documentationAssets(root: string): ProvenanceRule[] {
  const out: ProvenanceRule[] = [];
  for (const directory of ['docs', 'doc']) {
    let html: string;
    try {
      html = readFileSync(join(root, directory, 'index.html'), 'utf8');
    } catch {
      continue;
    }
    if (
      !/<p\b[^>]*class=["']tsd-generator["'][^>]*>Generated using <a\b[^>]*href=["']https:\/\/typedoc\.org\/["'][^>]*>TypeDoc<\/a>/.test(
        html,
      ) ||
      !/<script\b[^>]*src=["']assets\/main\.js["']/.test(html) ||
      !/<script\b[^>]*id=["']tsd-search-script["']/.test(html)
    )
      continue;
    for (const asset of ['main', 'icons', 'search', 'navigation', 'hierarchy'])
      out.push({
        pattern: `${directory}/assets/${asset}.js`,
        provenance: 'generated',
        why: 'TypeDoc default-theme output confirmed by its generator footer and script markers',
      });
  }
  return out;
}
