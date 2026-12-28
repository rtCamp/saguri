import { setImmediate as yieldToWorkers } from 'node:timers/promises';
import { type GraphDb, fileContentHash, scanSecrets } from '@saguri/core';
import type { FileParser, ParseOutcome, ParserPool } from '@saguri/parse';
import type { Registry } from '@saguri/registry';
import { type ParseCache, relocate } from './cache.ts';
import type { Changes } from './changes.ts';
import { statFile } from './discovery.ts';
import { isGenerated } from './generated.ts';
import type { Provenance } from './provenance.ts';
import type { IndexReport } from './report.ts';
import type { Writer } from './writer.ts';

interface FileFacts {
  path: string;
  hash: string;
  size: number;
  mtime: number | null;
}
type Parsed = FileFacts & { kind: 'parsed'; languageId: string; outcome: ParseOutcome };
type Prepared =
  | { kind: 'skip' }
  | { kind: 'failed'; path: string; error: string }
  | { kind: 'unchanged' }
  | (FileFacts & { kind: 'generated' })
  | Parsed;
/** A file whose source still has to be parsed. */
type ToParse = FileFacts & { kind: 'parse'; languageId: string; source: string };

interface Batch {
  prepared: Prepared[];
  pending: Promise<void>[];
  completion?: Promise<void>;
  workerTasks: number;
  failed?: boolean;
  error?: unknown;
}
const emptyBatch = (): Batch => ({ prepared: [], pending: [], workerTasks: 0 });
const BATCH_SIZE = 64;

interface BatchesOptions {
  root: string;
  db: GraphDb;
  registry: Registry;
  paths: readonly string[];
  classify: (path: string) => Provenance;
  changes: Changes;
  signature: string;
  cache: ParseCache;
  /** Exactly one of these is set when any file needs parsing. */
  pool: ParserPool | null;
  parser: FileParser | null;
  writer: Writer;
  report: IndexReport;
  onProgress: ((done: number, total: number) => void) | undefined;
}

/**
 * Parses source files and writes them to the graph.
 *
 * Parse workers may finish out of order, but the single SQLite writer must
 * consume files in discovery order. Keep one ready batch and dispatch one
 * bounded lookahead batch before writing it. Workers then parse while the
 * main thread writes; main-thread parsing keeps the single-batch path.
 */
export class Batches {
  readonly #options: BatchesOptions;
  #active = emptyBatch();
  #next = 0;
  #done = 0;
  writeSeconds = 0;

  constructor(options: BatchesOptions) {
    this.#options = options;
  }

  async run(): Promise<void> {
    const { pool } = this.#options;
    this.#fill(this.#active);
    while (this.#active.prepared.length) {
      await this.#active.completion;
      if (this.#active.failed) throw this.#active.error;
      const ready = this.#active;
      // Install the next batch before preparing it so cleanup also owns tasks
      // dispatched before a synchronous preparation/write failure.
      this.#active = emptyBatch();
      if (pool) this.#fill(this.#active);
      await this.#write(ready.prepared, !!pool && this.#active.workerTasks > 0);
      if (!pool) this.#fill(this.#active);
    }
  }

  /** Waits for every dispatched parse, whether or not its result was used. */
  settled(): Promise<unknown> {
    return Promise.allSettled(this.#active.pending);
  }

  #tick(): void {
    this.#done++;
    this.#options.onProgress?.(this.#done, this.#options.paths.length);
  }

  #fill(batch: Batch): void {
    const { paths } = this.#options;
    const { prepared, pending } = batch;
    for (let count = 0; this.#next < paths.length && count < BATCH_SIZE; count++) {
      const slot = prepared.length;
      const file = this.#inspect(paths[this.#next++]!);
      if (file.kind !== 'parse') {
        prepared[slot] = file;
        this.#tick();
        continue;
      }
      pending.push(this.#parse(batch, slot, file));
    }
    // Observe rejection immediately, including while the previous batch yields.
    // Re-throw at consumption; a lookahead cache/progress failure must not become
    // an unhandled rejection or let an incomplete batch enter the writer.
    batch.completion = Promise.all(pending).then(
      () => {},
      (error: unknown) => {
        batch.failed = true;
        batch.error = error;
      },
    );
  }

  /** Decides what a file needs, reading it only when the graph may be out of date. */
  #inspect(path: string): Prepared | ToParse {
    const { root, registry, changes, classify, report } = this.#options;
    const language = registry.languageForPath(path);
    if (!language) return { kind: 'skip' };
    if (changes.isUnchanged(path)) return { kind: 'unchanged' };

    let source: string;
    let stat;
    try {
      source = changes.read(path);
      stat = statFile(root, path);
    } catch (error) {
      return { kind: 'failed', path, error: (error as Error).message };
    }
    const hash = fileContentHash(source);
    if (changes.sourceIsCurrent(path, hash)) return { kind: 'unchanged' };
    const facts = { path, hash, size: stat?.size ?? source.length, mtime: stat?.mtime ?? null };

    // A minified bundle is not source. `assets/src/libs/d3.js` in one
    // WordPress plugin contributes 6,412 symbols named `Zn`, `a` and `Ru` --
    // 38% of that repository's references live in six vendored bundles, and
    // every one of those names is a candidate the name rungs have to consider.
    // Recorded so it is visible in the index, never parsed.
    if (isGenerated(path, source) || classify(path) === 'generated') return { kind: 'generated', ...facts };

    if (changes.previous.has(path)) report.changed++;
    else report.added++;
    const scanned = scanSecrets(source);
    if (scanned.fingerprints.length) report.flaggedSecrets.push(path);
    source = language.prepare ? language.prepare(scanned.source) : scanned.source;
    return { kind: 'parse', ...facts, languageId: language.id, source };
  }

  /** Parses one file into its slot, or takes the result from the cache. */
  #parse(batch: Batch, slot: number, file: ToParse): Promise<void> {
    const { cache, pool, parser, report, signature } = this.#options;
    const { source, kind: _, ...facts } = file;
    const { path, languageId } = file;
    const key = `${languageId}:${file.hash}:${signature}`;
    const cached = cache.get(key);
    if (cached) {
      report.cacheHits++;
      relocate(cached, path);
    }
    batch.prepared[slot] = { kind: 'skip' };
    // Dispatch now: deferring pool.parse to a microtask would leave workers
    // idle throughout the synchronous write of the previous batch.
    const parsing = cached
      ? Promise.resolve(cached)
      : pool
        ? pool.parse({ path, source, languageId })
        : Promise.resolve().then(() => parser!.parse({ path, source, languageId }));
    if (!cached && pool) batch.workerTasks++;
    return parsing.then(
      (outcome) => {
        if (!cached) cache.set(key, outcome);
        batch.prepared[slot] = { kind: 'parsed', ...facts, outcome };
        this.#tick();
      },
      (error) => {
        // One malformed file must not abort a whole index.
        batch.prepared[slot] = { kind: 'failed', path, error: (error as Error).message };
        this.#tick();
      },
    );
  }

  async #write(prepared: Prepared[], overlap: boolean): Promise<void> {
    const started = performance.now();
    const apply = async () => {
      let sliceStarted = performance.now();
      for (const entry of prepared) {
        // Worker results drive the pool's next-task dispatch on this thread.
        // Yield between complete file writes so a long batch cannot starve that
        // dispatch. The outer transaction stays open, each file's savepoint does
        // not. Neither worker callbacks nor cache writes use this connection.
        if (overlap && performance.now() - sliceStarted >= 8) {
          await yieldToWorkers();
          sliceStarted = performance.now();
        }
        this.#record(entry);
      }
    };
    // An unchanged/failed-only batch needs reporting, not a SQLite transaction.
    if (prepared.some((entry) => entry.kind === 'parsed' || entry.kind === 'generated'))
      await this.#options.db.transactionAsync(apply);
    else await apply();
    this.writeSeconds += (performance.now() - started) / 1000;
    prepared.length = 0;
  }

  #record(entry: Prepared): void {
    const { report } = this.#options;
    if (entry.kind === 'failed') report.failed.push({ path: entry.path, error: entry.error });
    else if (entry.kind === 'unchanged') report.unchanged++;
    else if (entry.kind === 'generated') this.#recordGenerated(entry);
    else if (entry.kind === 'parsed') this.#recordParsed(entry);
  }

  #recordGenerated({ path, hash, size, mtime }: FileFacts): void {
    const { db, writer, report } = this.#options;
    writer.writeAuxiliary({ path, contentHash: hash, size, mtime, provenance: 'generated' });
    report.generated.push(path);
    report.changedPaths.push(path);
    db.db.run('DELETE FROM file_health WHERE path=?', [path]);
    report.provenance.generated++;
  }

  #recordParsed({ path, hash, size, mtime, languageId, outcome }: Parsed): void {
    const { db, writer, report, classify } = this.#options;
    try {
      if (outcome.hasErrors) report.withSyntaxErrors++;
      const provenance = classify(path);
      writer.write({
        path,
        lang: languageId,
        contentHash: hash,
        size,
        mtime,
        result: outcome.result,
        provenance,
      });
      db.db.run('INSERT OR REPLACE INTO file_health VALUES(?,?,?)', [
        path,
        Number(outcome.hasErrors),
        JSON.stringify(report.flaggedSecrets.includes(path)),
      ]);
      report.provenance[provenance]++;
      report.changedPaths.push(path);
      report.parsed++;
    } catch (error) {
      // A write failure is a file failure too, exactly like a parse
      // failure -- it must not abort the whole index.
      report.failed.push({ path, error: (error as Error).message });
    }
  }
}
