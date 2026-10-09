import { parseDoc, docDrift } from '../../parse/src/docs.ts';
import { scanSecrets } from './secrets.ts';
import type { Statement } from '../../core/src/sqlite.ts';

import { type GraphDb, symbolId } from '@saguri/core';
import type { ExtractResult } from '@saguri/parse';

export interface FileWriteInput {
  path: string;
  lang: string;
  contentHash: string;
  size: number;
  mtime: number | null;
  result: ExtractResult;
  /** Where this file's code comes from. Defaults to the repository's own. */
  provenance?: string;
}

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
  readonly #db: GraphDb;
  readonly #insertFile: Statement;
  readonly #deleteFile: Statement;
  readonly #insertScope: Statement;
  readonly #insertSymbol: Statement;
  readonly #insertBinding: Statement;
  readonly #insertRef: Statement;
  readonly #linkScope: Statement;
  readonly #clearRefs: Statement;
  readonly #clearSymbols: Statement;
  readonly #clearScopes: Statement;
  readonly #ownerOf: Statement;

  readonly stats: WriteStats = {
    files: 0, scopes: 0, symbols: 0, bindings: 0, refs: 0, duplicateQnames: 0, crossFileCollisions: 0,
  };

  constructor(db: GraphDb) {
    this.#db = db;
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
    this.#clearSymbols = raw.prepare(`DELETE FROM symbols WHERE file_id = ?`);
    this.#clearScopes = raw.prepare(`DELETE FROM scopes WHERE file_id = ?`);
    this.#insertScope = raw.prepare(
      `INSERT INTO scopes (file_id, parent_id, kind, name, line_start, line_end, off_start, off_end)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    );
    this.#insertSymbol = raw.prepare(
      `INSERT INTO symbols (id, file_id, scope_id, kind, name, qname, lang,
         line_start, line_end, col_start, col_end, off_start, off_end,
         doc, signature, inline_source, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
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
    this.#ownerOf = raw.prepare(`SELECT file_id FROM symbols WHERE id = ?`);
    this.#linkScope = raw.prepare(`UPDATE scopes SET symbol_id = ? WHERE id = ?`);
    this.#insertRef = raw.prepare(
      `INSERT INTO refs (file_id, scope_id, name, receiver, role, line, col, off,
         resolved_symbol, confidence, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0.0, ?)`,
    );
  }

  /** Replaces a file's contents, preserving its id. */
  write(input: FileWriteInput): number {
    input = { ...input, result: JSON.parse(scanSecrets(JSON.stringify(input.result)).source) };
    const row = this.#insertFile.get(
      input.path, input.lang, input.contentHash, input.size, input.mtime, Date.now(),
      input.provenance ?? 'first_party',
    ) as { id: number } | null;
    if (!row) throw new Error(`failed to insert file row for ${input.path}`);
    const fileId = row.id;

    // refs before symbols before scopes: refs and scopes both reference
    // symbols, and symbols reference scopes.
    this.#clearRefs.run(fileId);
    this.#clearSymbols.run(fileId);
    this.#clearScopes.run(fileId);
    this.stats.files++;

    const scopeIds = new Map<number, number>();
    // Scopes are emitted parent-before-child, so a single pass resolves parents.
    for (const scope of input.result.scopes) {
      const parent = scope.parentLocalId === null ? null : (scopeIds.get(scope.parentLocalId) ?? null);
      const inserted = this.#insertScope.get(
        fileId, parent, scope.kind, scope.name,
        scope.lineStart, scope.lineEnd, scope.offStart, scope.offEnd,
      ) as { id: number } | null;
      if (!inserted) continue;
      scopeIds.set(scope.localId, inserted.id);
      this.stats.scopes++;
    }

    const seen = new Set<string>();
    for (const symbol of input.result.symbols) {
      let id = symbolId(input.lang, input.path, symbol.qname, symbol.discriminator);

      // Two declarations sharing a qualified name in one file -- conditional
      // definitions, or object-literal methods that share a bare name. They are
      // genuinely distinct declarations, so they get an ordinal rather than
      // being dropped; dropping them loses 1852 symbols on WordPress alone.
      if (seen.has(id)) {
        this.stats.duplicateQnames++;
        let ordinal = 1;
        do {
          id = symbolId(
            input.lang, input.path, symbol.qname,
            `${symbol.discriminator ?? ''}#${ordinal++}`,
          );
        } while (seen.has(id) && ordinal < 1000);
        if (seen.has(id)) continue;
      }
      seen.add(id);

      const owner = this.#ownerOf.get(id) as { file_id: number } | null;
      if (owner && owner.file_id !== fileId) this.stats.crossFileCollisions++;

      this.#insertSymbol.run(
        id, fileId,
        symbol.scopeLocalId === null ? null : (scopeIds.get(symbol.scopeLocalId) ?? null),
        symbol.kind, symbol.name, symbol.qname, input.lang,
        symbol.lineStart, symbol.lineEnd, symbol.colStart, symbol.colEnd,
        symbol.offStart, symbol.offEnd,
        symbol.doc ?? null, symbol.signature ?? null, symbol.inlineSource ?? null,
        JSON.stringify(symbol.meta ?? {}),
      );
      const fields = parseDoc(symbol.doc);
      this.#db.db.run('UPDATE symbols SET summary=?, doc_fields=?, doc_drift=?, content_hash=? WHERE id=?', [fields.summary, JSON.stringify(fields), Number(docDrift(fields, symbol.signature)), String(symbol.meta?.contentHash ?? input.contentHash), id]);
      this.stats.symbols++;

      // Link the scope this declaration opens back to it, so a reference can be
      // attributed to its enclosing symbol by walking the scope chain.
      if (symbol.opensScopeLocalId !== undefined) {
        const opened = scopeIds.get(symbol.opensScopeLocalId);
        if (opened !== undefined) this.#linkScope.run(id, opened);
      }
    }

    for (const binding of input.result.bindings) {
      const scopeId = scopeIds.get(binding.scopeLocalId);
      if (scopeId === undefined) continue;
      this.#insertBinding.run(
        scopeId, binding.localName, binding.targetQname, binding.kind, binding.sourceModule ?? null,
      );
      this.stats.bindings++;
    }

    for (const ref of input.result.refs) {
      const meta = { ...(ref.meta ?? {}), ...(ref.qualified ? { qualified: ref.qualified } : {}) };
      this.#insertRef.run(
        fileId,
        ref.scopeLocalId === null ? null : (scopeIds.get(ref.scopeLocalId) ?? null),
        ref.name, ref.receiver, ref.role, ref.line, ref.col, ref.off,
        JSON.stringify(meta),
      );
      this.stats.refs++;
    }

    return fileId;
  }

  /** Record a non-source file so a pack can find and read it. Never parsed. */
  writeAuxiliary(
    input: { path: string; contentHash: string; size: number; mtime: number | null; provenance?: string },
  ): void {
    this.#insertFile.get(
      input.path, null, input.contentHash, input.size, input.mtime, Date.now(),
      input.provenance ?? 'first_party',
    );
  }

  removeFile(path: string): void {
    this.#deleteFile.run(path);
  }
}
