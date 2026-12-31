import { parentPort, workerData } from 'node:worker_threads';
/**
 * The worker side of the parse pool.
 *
 * Lives here rather than in `@saguri/parse` because it needs to build a
 * `Registry` to get from language id to extractor, and `@saguri/parse` stays
 * pack-agnostic -- it only knows how to run whatever extractor it's handed.
 * `@saguri/indexer` already depends on `@saguri/registry` for the same reason
 * the main thread does, so this is the natural owner of the glue.
 *
 * Assembling the registry here independently of the one `index()` was called
 * with is deliberate short-cut, not an oversight: `buildRegistry()` is a pure
 * function of the static pack list, called from exactly one place in
 * production (the CLI), so a worker's copy and the caller's copy are always
 * the same value. If a caller ever needs a registry built from anything other
 * than `buildRegistry()`, this worker stops being correct for it and the
 * pool must be extended to ship a description of *which* registry to build,
 * not just fall back to single-threaded parsing silently.
 */
import { FileParser } from '@saguri/parse';
import { buildRegistry } from '@saguri/registry/packs';

const registry = buildRegistry();
const languages = registry
  .packs()
  .flatMap((pack) => pack.languages ?? [])
  .filter((language) => !workerData?.languageIds || workerData.languageIds.includes(language.id))
  .map((language) => ({
    id: language.id,
    grammarPath: language.grammarPath,
    extract: language.extract,
    ...(language.nativeGrammar ? { nativeGrammar: language.nativeGrammar } : {}),
  }));

const parserPromise = FileParser.create(languages);

parserPromise.then(
  () => parentPort!.postMessage({ type: 'ready' }),
  (error: Error) => parentPort!.postMessage({ type: 'ready', error: error.message }),
);

parentPort!.on('message', async (data: unknown) => {
  const message = data as { type: string; path: string; source: string; languageId: string };
  if (message.type === 'close') {
    try {
      (await parserPromise).close();
    } finally {
      parentPort!.close();
    }
    return;
  }
  if (message.type !== 'parse') return;

  try {
    const parser = await parserPromise;
    const outcome = parser.parse({
      path: message.path,
      source: message.source,
      languageId: message.languageId,
    });
    parentPort!.postMessage({ type: 'result', outcome });
  } catch (error) {
    parentPort!.postMessage({ type: 'result', error: (error as Error).message });
  }
});
