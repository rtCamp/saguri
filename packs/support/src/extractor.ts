import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { Extractor } from '@saguri/parse';

/** Metadata registries also run in workers that never parse other languages.
 * Load their extractor synchronously on first use, then reuse the same function. */
export function lazyExtractor(url: URL, name: string): Extractor {
  const require = createRequire(url);
  let extract: Extractor | undefined;
  return (input) => {
    extract ??= (require(fileURLToPath(url)) as Record<string, Extractor>)[name];
    if (!extract) throw new Error(`Missing extractor ${name} in ${url.href}`);
    return extract(input);
  };
}
