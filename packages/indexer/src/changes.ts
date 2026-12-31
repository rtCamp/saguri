import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type GraphDb, fileContentHash } from '@saguri/core';
import type { Provenance } from './provenance.ts';

interface ChangesOptions {
  root: string;
  db: GraphDb;
  classify: (path: string) => Provenance;
  /** Signature of the extractors about to run. */
  signature: string;
  provenanceSignature: string;
  /** Reparse everything, whatever the hashes say. */
  full: boolean;
}

/** What the previous run recorded, and which files have to be read again because of it. */
export class Changes {
  /** Content hash of every file the previous run recorded. */
  readonly previous: ReadonlyMap<string, string>;
  /**
   * An unchanged file skipped by content hash keeps whatever the *previous*
   * build's extractors produced. Upgrade saguri and every file in the repository
   * is unchanged, so a stale index survives silently and the numbers it reports
   * are the old code's. Comparing a signature of the extractors themselves is
   * what makes that impossible -- and reparsing WordPress core costs 3.5s, which
   * is not a price worth being wrong for.
   *
   * A fresh index has nothing to invalidate, and saying "reparsed everything" on
   * a first run is noise rather than news. Files without a signature were left by
   * a run that stopped before finishing, possibly by another version.
   */
  readonly extractorsChanged: boolean;
  readonly ownershipChanged: boolean;
  readonly #options: ChangesOptions;
  readonly full: boolean;
  readonly #failedBefore: ReadonlySet<string>;
  // An opt-in rule can move an unchanged file between source and auxiliary
  // (`build/hooks.py`): its hash still matches, but what was recorded for it
  // does not. Source rows carry a language unless recorded as generated;
  // auxiliary rows never do.
  readonly #recordedAsAuxiliary: ReadonlySet<string>;
  readonly #recordedAsSource: ReadonlySet<string>;
  readonly #moved = new Set<string>();
  readonly #unchanged = new Set<string>();
  readonly #sources = new Map<string, string>();

  constructor(options: ChangesOptions) {
    const { db } = options;
    const stored = db.db
      .query<{ path: string; content_hash: string; lang: string | null; provenance: string }, []>(
        'SELECT path, content_hash, lang, provenance FROM files',
      )
      .all();
    this.#options = options;
    this.previous = new Map(stored.map((r) => [r.path, r.content_hash] as const));
    this.#recordedAsAuxiliary = new Set(
      stored.filter((r) => r.lang === null && r.provenance !== 'generated').map((r) => r.path),
    );
    this.#recordedAsSource = new Set(stored.filter((r) => r.lang !== null).map((r) => r.path));
    this.extractorsChanged = stored.length > 0 && db.getMeta('extractor_signature') !== options.signature;
    this.ownershipChanged = db.getMeta('provenance_signature') !== options.provenanceSignature;
    this.full = options.full || this.extractorsChanged;
    this.#failedBefore = new Set<string>(
      (JSON.parse(db.getMeta('verification') ?? '{}').failed ?? []).map(
        (failure: { path: string }) => failure.path,
      ),
    );
  }

  /** The source files that must be parsed again. */
  dirty(paths: readonly string[]): string[] {
    return paths.filter((path) => this.#isDirty(path));
  }

  #isDirty(path: string): boolean {
    if (this.full || !this.previous.has(path) || this.#failedBefore.has(path)) return true;
    if (this.#recordedAsAuxiliary.has(path)) {
      this.#moved.add(path);
      return true;
    }
    try {
      if (this.ownershipChanged && this.#generatedFlipped(path)) {
        this.#moved.add(path);
        return true;
      }
      const source = readFileSync(join(this.#options.root, path), 'utf8');
      if (this.previous.get(path) === fileContentHash(source)) {
        this.#unchanged.add(path);
        return false;
      }
      if (this.#sources.size < 64 && source.length < 2_000_000) this.#sources.set(path, source);
      return true;
    } catch {
      return true;
    }
  }

  #generatedFlipped(path: string): boolean {
    const old = this.#options.db.db.prepare('SELECT provenance FROM files WHERE path=?').get(path) as {
      provenance: string;
    };
    return (old.provenance === 'generated') !== (this.#options.classify(path) === 'generated');
  }

  /** Known unchanged without reading the file again. */
  isUnchanged(path: string): boolean {
    return this.#unchanged.has(path);
  }

  /** The file's text, reusing the copy read while looking for changes. */
  read(path: string): string {
    const source = this.#sources.get(path) ?? readFileSync(join(this.#options.root, path), 'utf8');
    this.#sources.delete(path);
    return source;
  }

  /** Whether what the graph holds for a source file with this hash is still right. */
  sourceIsCurrent(path: string, hash: string): boolean {
    return (
      !this.full &&
      !this.#moved.has(path) &&
      !this.#failedBefore.has(path) &&
      this.previous.get(path) === hash
    );
  }

  /** The same question for a file that is recorded but never parsed. */
  auxiliaryIsCurrent(path: string, hash: string): boolean {
    return !this.full && !this.#recordedAsSource.has(path) && this.previous.get(path) === hash;
  }
}
