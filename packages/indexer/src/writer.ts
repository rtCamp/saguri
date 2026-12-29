import { parseDoc, docDrift } from '../../parse/src/docs.ts';
import type { Statement } from '../../core/src/sqlite.ts';

import { type GraphDb, symbolId, scanSecrets } from '@saguri/core';
import type { ExtractResult, ExtractedSymbol } from '@saguri/parse';
import { Impact, resolutionShape } from './impact.ts';

interface FileWriteInput {
  path: string;
  lang: string;
  contentHash: string;
  size: number;
  mtime: number | null;
  result: ExtractResult;
  /** Where this file's code comes from. Defaults to the repository's own. */
  provenance?: string;
}

/** Pack-local scope id -> database id. */
type ScopeIds = ReadonlyMap<number, number>;

export interface WriteStats {
  files: number;
  scopes: number;
  symbols: number;
  bindings: number;
  refs: number;
  duplicateQnames: number;
  /** Ids already owned by a different file -- a pack emitting non-unique
   *  qualified names. Reported rather than silently skipped. */
  crossFileCollisions: number;
}

/**
 * Persists extraction output.
 *
 * Pack-local scope ids are remapped to database ids here, so a pack never has
 * to know anything about storage. Symbol ids are derived from (lang, qname,
 * discriminator), which is what makes them survive edits -- see ids.ts.
 */
export class Writer {
  readonly impact: Impact;
  readonly removedSymbols: string[] = [];
  readonly #db: GraphDb;
  readonly #insertFile: Statement;
  readonly #deleteFile: Statement;
  readonly #insertScope: Statement;
  readonly #insertSymbol: Statement;
  readonly #insertBinding: Statement;
  readonly #insertRef: Statement;
  readonly #refBatches = new Map<number, Statement>();
  readonly #linkScope: Statement;
  readonly #clearRefs: Statement;
  readonly #clearScopes: Statement;

  readonly stats: WriteStats = {
    files: 0,
    scopes: 0,
    symbols: 0,
    bindings: 0,
    refs: 0,
    duplicateQnames: 0,
    crossFileCollisions: 0,
  };

  constructor(db: GraphDb) {
    this.#db = db;
    this.impact = new Impact(db);
    const raw = db.db;

    this.#insertFile = raw.prepare(
      `INSERT INTO files (path, lang, content_hash, size, mtime, indexed_at, provenance)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         lang = excluded.lang, content_hash = excluded.content_hash,
         size = excluded.size, mtime = excluded.mtime, indexed_at = excluded.indexed_at,
         provenance = excluded.provenance
       RETURNING id`,
    );
    this.#deleteFile = raw.prepare(`DELETE FROM files WHERE path = ?`);
    // Children are cleared individually rather than by deleting the file row.
    // Deleting the row would allocate a NEW file id on re-insert, and
    // deps.depends_on cascades -- silently destroying every inbound dependency
    // and leaving dependents un-relinked after an edit.
    this.#clearRefs = raw.prepare(`DELETE FROM refs WHERE file_id = ?`);
    this.#clearScopes = raw.prepare(`DELETE FROM scopes WHERE file_id = ?`);
    this.#insertScope = raw.prepare(
      `INSERT INTO scopes (file_id, parent_id, kind, name, line_start, line_end, off_start, off_end)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#insertSymbol = raw.prepare(
      `INSERT INTO symbols (id, file_id, scope_id, kind, name, qname, lang,
         line_start, line_end, col_start, col_end, off_start, off_end,
         doc, signature, inline_source, meta, content_hash, summary, doc_fields, doc_drift)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET scope_id=excluded.scope_id, kind=excluded.kind,
         name=excluded.name,qname=excluded.qname,lang=excluded.lang,
         line_start=excluded.line_start,line_end=excluded.line_end,col_start=excluded.col_start,col_end=excluded.col_end,
         off_start=excluded.off_start,off_end=excluded.off_end,doc=excluded.doc,
         signature=excluded.signature,inline_source=excluded.inline_source,meta=excluded.meta,
         content_hash=excluded.content_hash,summary=excluded.summary,doc_fields=excluded.doc_fields,doc_drift=excluded.doc_drift
       WHERE symbols.file_id=excluded.file_id`,
    );
    this.#insertBinding = raw.prepare(
      /*
       * One row per (scope, name), and a name bound twice has to be reconciled
       * rather than raced.
       *
       * `DO NOTHING` kept whichever the pack emitted first, which for
       * `$tool = new Reader(); if (...) { $tool = new Writer(); }` means the
       * resolver reads a type that holds on one path out of two -- a guess
       * wearing a type's clothes, and worse than not knowing. Two *different*
       * stated types collapse to no type: the name is a local, and which class
       * it holds is not knowable from the scope. One stated type and one silence
       * keep the type, which is what an untyped parameter later assigned a
       * `new Foo` should mean.
       *
       * This is scope-wide, not flow-sensitive: the type holds for the whole
       * scope including lines above the assignment. `instanceof` narrowing is
       * the one place a pack opens a block scope to say otherwise.
       */
      `INSERT INTO bindings (scope_id, local_name, target_qname, target_symbol, kind, source_module)
       VALUES (?, ?, ?, NULL, ?, ?)
       ON CONFLICT(scope_id, local_name) DO UPDATE SET target_qname = CASE
         WHEN bindings.target_qname IS NULL              THEN excluded.target_qname
         WHEN excluded.target_qname IS NULL              THEN bindings.target_qname
         WHEN bindings.target_qname = excluded.target_qname THEN bindings.target_qname
       END,
       -- A global declaration and an assignment to the same name in one scope
       -- merge into one row, and which came first in the source must not decide
       -- what the row means: a name declared global here is a global.
       kind = CASE WHEN 'global' IN (bindings.kind, excluded.kind) THEN 'global' ELSE bindings.kind END`,
    );
    this.#linkScope = raw.prepare(`UPDATE scopes SET symbol_id = ? WHERE id = ?`);
    this.#insertRef = raw.prepare(
      `INSERT INTO refs (file_id, scope_id, name, receiver, role, line, col, off,
         resolved_symbol, confidence, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0.0, ?)`,
    );
  }

  /** Replaces a file's contents, preserving its id. */
  write(input: FileWriteInput): number {
    const stats = { ...this.stats };
    const changes = this.impact.changes;
    const before = {
      names: changes.names.length,
      dependents: changes.dependents.length,
      global: changes.global,
      removed: this.removedSymbols.length,
    };
    this.#db.db.exec('SAVEPOINT write_file');
    try {
      const id = this.writeFile(input);
      this.#db.db.exec('RELEASE write_file');
      return id;
    } catch (error) {
      this.#db.db.exec('ROLLBACK TO write_file; RELEASE write_file');
      Object.assign(this.stats, stats);
      changes.names.length = before.names;
      changes.dependents.length = before.dependents;
      changes.global = before.global;
      this.removedSymbols.length = before.removed;
      throw error;
    }
  }

  private writeFile(input: FileWriteInput): number {
    const scanned = scanSecrets(JSON.stringify(input.result));
    // Parse outcomes already obey the plain-JSON pack contract. Copy their
    // entire object graph only when sanitization actually changed a value.
    if (scanned.fingerprints.length) input = { ...input, result: JSON.parse(scanned.source) };
    const row = this.#insertFile.get(
      input.path,
      input.lang,
      input.contentHash,
      input.size,
      input.mtime,
      Date.now(),
      input.provenance ?? 'first_party',
    ) as { id: number } | null;
    if (!row) throw new Error(`failed to insert file row for ${input.path}`);
    const fileId = row.id;

    const previous = this.#db.db.prepare('SELECT id FROM symbols WHERE file_id=?').all(fileId) as {
      id: string;
    }[];
    // Scope deletion nulls a surviving symbol's scope pointer, not its inbound
    // reference targets. Reattach those symbols to the new scopes below.
    this.#clearRefs.run(fileId);
    this.#clearScopes.run(fileId);
    this.stats.files++;

    const scopeIds = this.#writeScopes(fileId, input.result);
    const seen = new Set<string>();
    const ids = this.#writeSymbols(fileId, input, scopeIds, seen);
    this.#writeBindings(input.result, scopeIds);
    this.#writeRefs(fileId, input.result, scopeIds);

    this.impact.update(fileId, input.lang, resolutionShape(input.result, ids));
    for (const { id } of previous) if (!seen.has(id)) this.removeSymbol(id);

    return fileId;
  }

  #writeScopes(fileId: number, result: ExtractResult): ScopeIds {
    const scopeIds = new Map<number, number>();
    // Scopes are emitted parent-before-child, so a single pass resolves parents.
    for (const scope of result.scopes) {
      const parent = scope.parentLocalId === null ? null : (scopeIds.get(scope.parentLocalId) ?? null);
      const inserted = this.#insertScope.run(
        fileId,
        parent,
        scope.kind,
        scope.name,
        scope.lineStart,
        scope.lineEnd,
        scope.offStart,
        scope.offEnd,
      );
      scopeIds.set(scope.localId, Number(inserted.lastInsertRowid));
      this.stats.scopes++;
    }
    return scopeIds;
  }

  /**
   * Two declarations sharing a qualified name in one file -- conditional
   * definitions, or object-literal methods that share a bare name. They are
   * genuinely distinct declarations, so they get an ordinal rather than
   * being dropped; dropping them loses 1852 symbols on WordPress alone.
   */
  #freshId(input: FileWriteInput, symbol: ExtractedSymbol, seen: ReadonlySet<string>): string | null {
    const id = symbolId(input.lang, input.path, symbol.qname, symbol.discriminator);
    if (!seen.has(id)) return id;
    this.stats.duplicateQnames++;
    for (let ordinal = 1; ordinal < 1000; ordinal++) {
      const next = symbolId(input.lang, input.path, symbol.qname, `${symbol.discriminator ?? ''}#${ordinal}`);
      if (!seen.has(next)) return next;
    }
    return null;
  }

  /** Writes the file's symbols, adding every id it claims to `seen`. */
  #writeSymbols(
    fileId: number,
    input: FileWriteInput,
    scopeIds: ScopeIds,
    seen: Set<string>,
  ): Map<ExtractedSymbol, string> {
    const ids = new Map<ExtractedSymbol, string>();
    for (const symbol of input.result.symbols) {
      const id = this.#freshId(input, symbol, seen);
      if (id === null) continue;
      seen.add(id);
      ids.set(symbol, id);

      const fields = parseDoc(symbol.doc);
      const inserted = this.#insertSymbol.run(
        id,
        fileId,
        symbol.scopeLocalId === null ? null : (scopeIds.get(symbol.scopeLocalId) ?? null),
        symbol.kind,
        symbol.name,
        symbol.qname,
        input.lang,
        symbol.lineStart,
        symbol.lineEnd,
        symbol.colStart,
        symbol.colEnd,
        symbol.offStart,
        symbol.offEnd,
        symbol.doc ?? null,
        symbol.signature ?? null,
        symbol.inlineSource ?? null,
        JSON.stringify(symbol.meta ?? {}),
        String(symbol.meta?.contentHash ?? input.contentHash),
        fields.summary,
        JSON.stringify(fields),
        Number(docDrift(fields, symbol.signature)),
      );
      if (!inserted.changes) {
        this.stats.crossFileCollisions++;
        ids.delete(symbol);
        continue;
      }
      this.stats.symbols++;

      // Link the scope this declaration opens back to it, so a reference can be
      // attributed to its enclosing symbol by walking the scope chain.
      if (symbol.opensScopeLocalId !== undefined) {
        const opened = scopeIds.get(symbol.opensScopeLocalId);
        if (opened !== undefined) this.#linkScope.run(id, opened);
      }
    }
    return ids;
  }

  #writeBindings(result: ExtractResult, scopeIds: ScopeIds): void {
    for (const binding of result.bindings) {
      const scopeId = scopeIds.get(binding.scopeLocalId);
      if (scopeId === undefined) continue;
      this.#insertBinding.run(
        scopeId,
        binding.localName,
        binding.targetQname,
        binding.kind,
        binding.sourceModule ?? null,
      );
      this.stats.bindings++;
    }
  }

  /** An insert for this many references at once. */
  #refStatement(length: number): Statement {
    let statement = this.#refBatches.get(length);
    if (!statement) {
      statement =
        length === 1
          ? this.#insertRef
          : this.#db.db.prepare(`INSERT INTO refs
        (file_id,scope_id,name,receiver,role,line,col,off,resolved_symbol,confidence,meta)
        VALUES ${Array(length).fill('(?,?,?,?,?,?,?,?,NULL,0.0,?)').join(',')}`);
      this.#refBatches.set(length, statement);
    }
    return statement;
  }

  #writeRefs(fileId: number, result: ExtractResult, scopeIds: ScopeIds): void {
    for (let offset = 0; offset < result.refs.length; offset += 32) {
      const length = Math.min(32, result.refs.length - offset);
      const statement = this.#refStatement(length);
      const values: (string | number | null)[] = [];
      for (let i = offset; i < offset + length; i++) {
        const ref = result.refs[i]!;
        const meta = { ...(ref.meta ?? {}), ...(ref.qualified ? { qualified: ref.qualified } : {}) };
        values.push(
          fileId,
          ref.scopeLocalId === null ? null : (scopeIds.get(ref.scopeLocalId) ?? null),
          ref.name,
          ref.receiver,
          ref.role,
          ref.line,
          ref.col,
          ref.off,
          JSON.stringify(meta),
        );
      }
      statement.run(...values);
      this.stats.refs += length;
    }
  }

  /** Record a non-source file so a pack can find and read it. Never parsed. */
  writeAuxiliary(input: {
    path: string;
    contentHash: string;
    size: number;
    mtime: number | null;
    provenance?: string;
  }): void {
    const old = this.#db.db.prepare('SELECT id,lang FROM files WHERE path=?').get(input.path) as {
      id: number;
      lang: string | null;
    } | null;
    if (old?.lang) {
      this.impact.remove(old.id);
      for (const symbol of this.#db.db.prepare('SELECT id FROM symbols WHERE file_id=?').all(old.id) as {
        id: string;
      }[])
        this.removeSymbol(symbol.id);
      this.#clearRefs.run(old.id);
      this.#clearScopes.run(old.id);
      this.#db.db.run('DELETE FROM file_shapes WHERE file_id=?', [old.id]);
    }
    this.#insertFile.get(
      input.path,
      null,
      input.contentHash,
      input.size,
      input.mtime,
      Date.now(),
      input.provenance ?? 'first_party',
    );
  }

  removeFile(path: string): void {
    const row = this.#db.db.prepare('SELECT id FROM files WHERE path=?').get(path) as { id: number } | null;
    if (row) {
      this.impact.remove(row.id);
      for (const symbol of this.#db.db.prepare('SELECT id FROM symbols WHERE file_id=?').all(row.id) as {
        id: string;
      }[])
        this.removeSymbol(symbol.id);
    }
    this.#deleteFile.run(path);
  }

  private removeSymbol(id: string): void {
    this.#db.db.run('DELETE FROM edges WHERE src=? OR dst=?', [id, id]);
    this.#db.db.run('DELETE FROM entry_points WHERE symbol_id=?', [id]);
    this.#db.db.run('DELETE FROM symbols WHERE id=?', [id]);
    this.removedSymbols.push(id);
  }
}
