/** Domain types. Deliberately free of language and framework vocabulary --
 *  `kind` and `type` are registry-validated strings, not unions, so a pack can
 *  add a symbol kind or edge type without editing core. */

export type SymbolId = string;
export type EntityId = string;
export type FileId = number;
export type ScopeId = number;

export interface Range {
  lineStart: number;
  lineEnd: number;
  colStart: number;
  colEnd: number;
  offStart: number;
  offEnd: number;
}

export interface FileRow {
  id: FileId;
  path: string;
  lang: string | null;
  contentHash: string;
  size: number;
  mtime: number | null;
  indexedAt: number;
}

export type ScopeKind = 'file' | 'namespace' | 'class' | 'function' | 'block';

export interface ScopeRow {
  id: ScopeId;
  fileId: FileId;
  parentId: ScopeId | null;
  kind: ScopeKind;
  name: string | null;
  lineStart: number;
  lineEnd: number;
  offStart: number;
  offEnd: number;
}

export interface SymbolRow extends Range {
  id: SymbolId;
  fileId: FileId;
  scopeId: ScopeId | null;
  kind: string;
  name: string;
  qname: string;
  lang: string;
  doc: string | null;
  signature: string | null;
  inlineSource: string | null;
  meta: Record<string, unknown>;
}

export type BindingKind =
  | 'import'
  | 'use'
  | 'alias'
  | 'param'
  /** A parameter taken out of an object: `({ onClose }) =>`. */
  | 'prop'
  /** A name for the class the code is written in: PHP's `self`. */
  | 'self'
  /** A name for the class it extends: PHP's `parent`. */
  | 'parent'
  /**
   * A name for the object's *runtime* class: `$this`, `static`, `this`, Python's
   * `self`. A method call on it can land in an override in any subclass.
   */
  | 'this'
  | 'catch'
  /** A local whose type an assignment states: `$errors = new WP_Error()`. */
  | 'assign'
  /** A field whose type a declaration, a docblock, or an assignment states. */
  | 'field'
  /** A name declared in an enclosing global scope: PHP's `global $wpdb`. */
  | 'global';

export interface BindingRow {
  scopeId: ScopeId;
  localName: string;
  targetQname: string | null;
  targetSymbol: SymbolId | null;
  kind: BindingKind;
}

export type RefRole =
  | 'call'
  | 'new'
  | 'extends'
  | 'implements'
  | 'return-type'
  | 'read'
  | 'write';

export interface RefRow {
  id: number;
  fileId: FileId;
  scopeId: ScopeId | null;
  name: string;
  receiver: string | null;
  role: RefRole;
  line: number;
  col: number;
  off: number;
  /** null means unresolved -- a queryable backlog, never a silent drop. */
  resolvedSymbol: SymbolId | null;
  confidence: number;
  meta: Record<string, unknown>;
}

export interface EdgeRow {
  src: string;
  dst: string;
  type: string;
  confidence: number;
  weight: number;
  meta: Record<string, unknown>;
}

export interface EntityRow {
  id: EntityId;
  framework: string;
  kind: string;
  name: string;
  definedBy: SymbolId | null;
  meta: Record<string, unknown>;
}

/** A single occurrence, stored in edge meta so callers can be located without
 *  opening the file. */
export interface CallSite {
  path: string;
  line: number;
  col: number;
  off: number;
}

/** Every bounded result says whether it was cut short: an agent that does not
 *  know it got a partial answer re-queries or reasons wrongly. */
export interface Bounded<T> {
  items: T[];
  truncated: boolean;
  total?: number;
  cursor?: string;
}

export interface FamilyQuality {
  version: 1;
  scope: 'canonical_family';
  matching: { cutoff: number; small_signature_cutoff: number; min_shared_tokens: number; max_flows: number };
  flow_count: number;
  average_pairwise_jaccard: number | null;
  minimum_pairwise_jaccard: number | null;
  minimum_shared_tokens: number | null;
  shared_token_count: number;
  shared_symbol_count: number;
  suspect: boolean;
  reasons: string[];
}
