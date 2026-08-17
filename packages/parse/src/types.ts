import type { BindingKind, RefRole, ScopeKind } from '@codegraph/core';

/**
 * The extraction contract between core and a language pack.
 *
 * Everything here is plain JSON so a result can cross a worker boundary
 * unchanged. Ids are pack-local integers that the indexer remaps to database
 * ids on insert, which keeps a pack from having to know anything about storage.
 */

/** A tree-sitter node, narrowed to what extraction is allowed to touch. */
export interface Node {
  readonly type: string;
  readonly text: string;
  readonly isNamed: boolean;
  readonly startPosition: { row: number; column: number };
  readonly endPosition: { row: number; column: number };
  readonly startIndex: number;
  readonly endIndex: number;
  readonly namedChildCount: number;
  readonly childCount: number;
  child(i: number): Node | null;
  namedChild(i: number): Node | null;
  childForFieldName(field: string): Node | null;
  readonly children: Node[];
  readonly namedChildren: Node[];
  readonly parent: Node | null;
}

export interface ExtractInput {
  /** Repo-relative path, forward slashes. */
  readonly path: string;
  readonly source: string;
  readonly root: Node;
}

export interface ExtractedScope {
  localId: number;
  parentLocalId: number | null;
  kind: ScopeKind;
  name: string | null;
  lineStart: number;
  lineEnd: number;
  offStart: number;
  offEnd: number;
}

export interface ExtractedSymbol {
  scopeLocalId: number | null;
  kind: string;
  name: string;
  /** Fully qualified, e.g. `App\Services\Base::go`. Drives the stable id. */
  qname: string;
  /** Disambiguates overloads and anonymous functions that share a qname. Must
   *  be a stable ordinal within the enclosing scope -- never a line number, or
   *  ids stop surviving edits. */
  discriminator?: string;
  lineStart: number;
  lineEnd: number;
  colStart: number;
  colEnd: number;
  offStart: number;
  offEnd: number;
  /** Only when a real doc comment exists. Never synthesised. */
  doc?: string;
  signature?: string;
  /** Small bodies are inlined so an agent can read them without a file round trip. */
  inlineSource?: string;
  /** The scope this declaration opens, if any. Lets a reference be attributed
   *  to its enclosing symbol by walking the scope chain, rather than by line. */
  opensScopeLocalId?: number;
  meta?: Record<string, unknown>;
}

export interface ExtractedBinding {
  scopeLocalId: number;
  localName: string;
  targetQname: string | null;
  kind: BindingKind;
  /**
   * The module the name was imported from, as written: `pydantic`,
   * `./lib/util.js`, `App\Models`.
   *
   * This is what separates "a call into a dependency" from "a call the packs
   * are blind to". Relative specifiers are repo-internal, so one that resolves
   * to nothing is a real gap; a bare package name never had a definition here
   * to find.
   */
  sourceModule?: string;
}

export interface ExtractedRef {
  scopeLocalId: number | null;
  name: string;
  /** Textual receiver as written (`$this`, `self`, `$repo`), for M2's
   *  type inference. Null for free functions. */
  receiver: string | null;
  role: RefRole;
  line: number;
  col: number;
  off: number;
  /** Fully-qualified target when the source says so outright (`\Foo\bar()`). */
  qualified?: string;
  meta?: Record<string, unknown>;
}

/** A module-level dependency, resolved to a file in M2 and recorded in `deps`
 *  so incremental relink knows which files to revisit. */
export interface ExtractedImport {
  specifier: string;
  scopeLocalId: number | null;
  line: number;
  kind: 'use' | 'require' | 'import';
}

export interface ExtractResult {
  scopes: ExtractedScope[];
  symbols: ExtractedSymbol[];
  bindings: ExtractedBinding[];
  refs: ExtractedRef[];
  imports: ExtractedImport[];
  /** Non-fatal problems, surfaced by `cg doctor` rather than swallowed. */
  warnings?: string[];
}

export type Extractor = (input: ExtractInput) => ExtractResult;

export function emptyResult(): ExtractResult {
  return { scopes: [], symbols: [], bindings: [], refs: [], imports: [] };
}
