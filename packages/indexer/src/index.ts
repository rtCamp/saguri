import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { type GraphDb, fileContentHash } from '@codegraph/core';
import { FileParser } from '@codegraph/parse';
import type { Registry } from '@codegraph/registry';

import { discover, statFile } from './discovery.ts';
import { Writer, type WriteStats } from './writer.ts';

export { discover, statFile } from './discovery.ts';
export { Writer, type WriteStats } from './writer.ts';

export interface IndexOptions {
  root: string;
  registry: Registry;
  db: GraphDb;
  /** Re-index everything, ignoring content hashes. */
  full?: boolean;
  onProgress?: (done: number, total: number) => void;
}

export interface IndexReport {
  root: string;
  discovered: number;
  parsed: number;
  unchanged: number;
  removed: number;
  /** Non-source files recorded for framework packs to read. */
  auxiliary: number;
  failed: { path: string; error: string }[];
  withSyntaxErrors: number;
  stats: WriteStats;
  seconds: number;
  truncated: boolean;
  /** Paths reparsed or removed this run -- the input to incremental relink. */
  changedPaths: string[];
}

/**
 * Index a repository.
 *
 * Incremental by content hash: unchanged files are skipped entirely, deleted
 * files are dropped by cascade. Note this is incremental *parsing* only --
 * resolution is a separate phase (M2) with its own dependency-driven
 * incrementality, which is the part prototype never had.
 */
export async function index(options: IndexOptions): Promise<IndexReport> {
  const started = performance.now();
  const { root, registry, db } = options;

  const languages = registry
    .packs()
    .flatMap((pack) => pack.languages ?? [])
    .map((language) => ({ id: language.id, grammarPath: language.grammarPath, extract: language.extract }));

  if (languages.length === 0) throw new Error('no language packs registered');

  const found = discover({
    root,
    extensions: registry.extensions(),
    extraPatterns: registry.fileReaderPatterns(),
  });
  const parser = await FileParser.create(languages);

  const previous = new Map(
    db.db
      .query<{ path: string; content_hash: string }, []>('SELECT path, content_hash FROM files')
      .all()
      .map((r) => [r.path, r.content_hash] as const),
  );

  const report: IndexReport = {
    root,
    discovered: found.paths.length,
    parsed: 0,
    unchanged: 0,
    removed: 0,
    auxiliary: 0,
    failed: [],
    withSyntaxErrors: 0,
    stats: { files: 0, scopes: 0, symbols: 0, bindings: 0, refs: 0, duplicateQnames: 0, crossFileCollisions: 0 },
    seconds: 0,
    truncated: found.truncated,
    changedPaths: [],
  };

  const writer = new Writer(db);
  const present = new Set([...found.paths, ...found.auxiliary]);

  db.transaction(() => {
    for (const path of previous.keys()) {
      if (!present.has(path)) {
        writer.removeFile(path);
        report.changedPaths.push(path);
        report.removed++;
      }
    }

    let done = 0;
    for (const path of found.paths) {
      done++;
      options.onProgress?.(done, found.paths.length);

      const language = registry.languageForPath(path);
      if (!language) continue;

      let source: string;
      let stat;
      try {
        source = readFileSync(join(root, path), 'utf8');
        stat = statFile(root, path);
      } catch (error) {
        report.failed.push({ path, error: (error as Error).message });
        continue;
      }

      const hash = fileContentHash(source);
      if (!options.full && previous.get(path) === hash) {
        report.unchanged++;
        continue;
      }

      try {
        const outcome = parser.parse({ path, source, languageId: language.id });
        if (outcome.hasErrors) report.withSyntaxErrors++;
        writer.write({
          path,
          lang: language.id,
          contentHash: hash,
          size: stat?.size ?? source.length,
          mtime: stat?.mtime ?? null,
          result: outcome.result,
        });
        report.changedPaths.push(path);
        report.parsed++;
      } catch (error) {
        // One malformed file must not abort a whole index.
        report.failed.push({ path, error: (error as Error).message });
      }
    }

    // Non-source files a pack asked for -- schema and configuration. Recorded
    // with no language and never parsed; a framework pass reads them directly.
    for (const path of found.auxiliary) {
      try {
        const source = readFileSync(join(root, path), 'utf8');
        const hash = fileContentHash(source);
        if (!options.full && previous.get(path) === hash) continue;
        const stat = statFile(root, path);
        writer.writeAuxiliary({
          path,
          contentHash: hash,
          size: stat?.size ?? source.length,
          mtime: stat?.mtime ?? null,
        });
        report.auxiliary++;
      } catch (error) {
        report.failed.push({ path, error: (error as Error).message });
      }
    }

    db.setMeta('indexed_at', String(Date.now()));
    db.setMeta('root', root);
  });

  report.stats = writer.stats;
  report.seconds = (performance.now() - started) / 1000;
  return report;
}
