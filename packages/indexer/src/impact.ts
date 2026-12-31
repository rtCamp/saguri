import { fileContentHash, type GraphDb } from '@saguri/core';
import type { ExtractResult, ExtractedSymbol } from '@saguri/parse';

export interface ResolutionChanges {
  names: { lang: string; name: string; qname: string }[];
  dependents: string[];
  global: boolean;
}
interface Shape {
  symbols: Record<string, { name: string; qname: string; hash: string; initializer?: true }>;
  module: boolean;
  environment: string;
}

/** Source coordinates and body hashes are not exported resolution facts. */
export function resolutionShape(result: ExtractResult, ids: ReadonlyMap<ExtractedSymbol, string>): Shape {
  const scopes = new Map(result.scopes.map((scope) => [scope.localId, scope]));
  const owners = new Map<number, string>();
  const ownerCache = new Map<number | null, string | null>();
  const lineageCache = new Map<number | null, unknown[]>();
  for (const [symbol, id] of ids)
    if (symbol.kind !== 'file' && symbol.opensScopeLocalId !== undefined)
      owners.set(symbol.opensScopeLocalId, id);
  const owner = (scope: number | null): string | null => {
    if (ownerCache.has(scope)) return ownerCache.get(scope)!;
    const original = scope;
    for (let depth = 0; scope !== null && depth < 64; depth++) {
      if (owners.has(scope)) {
        const id = owners.get(scope)!;
        ownerCache.set(original, id);
        return id;
      }
      scope = scopes.get(scope)?.parentLocalId ?? null;
    }
    ownerCache.set(original, null);
    return null;
  };
  const lineage = (scope: number | null): unknown[] => {
    if (lineageCache.has(scope)) return lineageCache.get(scope)!;
    const original = scope;
    const chain: unknown[] = [];
    for (let depth = 0; scope !== null && depth < 64; depth++) {
      const current = scopes.get(scope);
      if (!current) break;
      chain.push([current.kind, current.name, owners.get(scope) ?? null]);
      scope = current.parentLocalId;
    }
    lineageCache.set(original, chain);
    return chain;
  };
  const evidence = new Map<string | null, unknown[]>();
  const add = (id: string | null, value: unknown) => {
    const list = evidence.get(id) ?? [];
    list.push(value);
    evidence.set(id, list);
  };
  for (const binding of result.bindings)
    add(owner(binding.scopeLocalId), [
      'binding',
      lineage(binding.scopeLocalId),
      binding.localName,
      binding.targetQname,
      binding.kind,
      binding.sourceModule ?? null,
    ]);
  // A class's listed classes (`listedIn`) are what a parent's `static::` loop
  // constructs, in a file that never names this one.
  for (const ref of result.refs)
    if (['return-type', 'extends', 'implements'].includes(ref.role) || ref.meta?.listedIn !== undefined)
      add(owner(ref.scopeLocalId), [
        'ref',
        lineage(ref.scopeLocalId),
        ref.name,
        ref.receiver,
        ref.role,
        ref.qualified ?? null,
        ...(ref.meta?.listedIn !== undefined ? [ref.meta.listedIn] : []),
      ]);
  const symbols: Shape['symbols'] = {};
  for (const [symbol, id] of ids) {
    if (symbol.kind === 'file') continue;
    const { contentHash: _bodyHash, ...meta } = symbol.meta ?? {};
    const facts = [
      symbol.kind,
      symbol.name,
      symbol.qname,
      lineage(symbol.scopeLocalId),
      meta,
      symbol.signature ?? null,
      evidence.get(id) ?? [],
    ];
    symbols[id] = {
      name: symbol.name,
      qname: symbol.qname,
      hash: fileContentHash(JSON.stringify(facts)),
      // A constructor appearing or going changes what constructing this class,
      // or any subclass declaring none, runs -- in files that never name it.
      ...(symbol.meta?.initializer === true ? { initializer: true as const } : {}),
    };
  }
  // Module-level imports and global type assignments can alter other files'
  // bindings even when no call currently points back to this file. Fall back to
  // a full relink when these change; a name-only optimization is unsafe here.
  const globalNames = new Set(
    result.bindings.filter((binding) => binding.kind === 'global').map((binding) => binding.localName),
  );
  const globals = result.bindings
    .filter((binding) => globalNames.has(binding.localName))
    .map((binding) => [binding.localName, binding.targetQname, binding.kind])
    .sort();
  const file = result.symbols.find((symbol) => symbol.kind === 'file');
  const module = file?.meta?.module === true;
  // Whether a global is assigned anywhere decides whether readers in other
  // files abstain on it, so the set of globals this file writes is part of the
  // environment too, whatever the right-hand sides are.
  // Which of them are written untyped decides whether the global is typed.
  const writes = file?.meta?.globalWrites ?? [];
  const untyped = file?.meta?.untypedGlobalWrites ?? [];
  return {
    symbols,
    module,
    environment: fileContentHash(
      JSON.stringify([
        evidence.get(null) ?? [],
        globals,
        result.imports.map(({ specifier, kind }) => [specifier, kind]),
        ...(Array.isArray(writes) && writes.length > 0 ? [writes] : []),
        ...(Array.isArray(untyped) && untyped.length > 0 ? [untyped] : []),
      ]),
    ),
  };
}

/** Collects what changed, until something means every file must be linked again. */
export class Impact {
  readonly changes: ResolutionChanges = { names: [], dependents: [], global: false };
  readonly db: GraphDb;
  constructor(db: GraphDb) {
    this.db = db;
  }
  dependents(fileId: number): void {
    if (this.changes.global) return;
    const paths = this.db.db
      .prepare(
        `WITH RECURSIVE affected(id) AS (
      SELECT file_id FROM deps WHERE depends_on=? UNION SELECT d.file_id FROM deps d JOIN affected a ON d.depends_on=a.id
    ) SELECT f.path FROM affected a JOIN files f ON f.id=a.id ORDER BY f.path`,
      )
      .all(fileId) as { path: string }[];
    this.changes.dependents.push(...paths.map((row) => row.path));
  }
  update(fileId: number, lang: string, shape: Shape): void {
    if (!this.changes.global) this.compare(fileId, lang, shape);
    this.db.db.run(
      'INSERT INTO file_shapes VALUES(?,?) ON CONFLICT(file_id) DO UPDATE SET shape=excluded.shape',
      [fileId, JSON.stringify(shape)],
    );
  }
  private compare(fileId: number, lang: string, shape: Shape): void {
    const row = this.db.db.prepare('SELECT shape FROM file_shapes WHERE file_id=?').get(fileId) as {
      shape: string;
    } | null;
    const previous: Shape | null = row ? JSON.parse(row.shape) : null;
    if (!previous) {
      // A pre-upgrade file has no trustworthy old surface to compare.
      if (this.db.db.prepare('SELECT 1 FROM deps WHERE depends_on=? LIMIT 1').get(fileId))
        this.changes.global = true;
      const empty = resolutionShape(
        { scopes: [], symbols: [], bindings: [], refs: [], imports: [] },
        new Map(),
      );
      if (shape.environment !== empty.environment) this.changes.global = true;
    } else if (previous.environment !== shape.environment || previous.module !== shape.module)
      this.changes.global = true;
    let existingChanged = false;
    for (const id of new Set([...Object.keys(previous?.symbols ?? {}), ...Object.keys(shape.symbols)])) {
      const before = previous?.symbols[id],
        after = shape.symbols[id];
      if (before?.hash === after?.hash) continue;
      if (before?.initializer || after?.initializer) existingChanged = true;
      if (before) {
        existingChanged = true;
        this.changes.names.push({ lang, name: before.name, qname: before.qname });
      }
      if (after) this.changes.names.push({ lang, name: after.name, qname: after.qname });
    }
    if (existingChanged) this.dependents(fileId);
  }
  remove(fileId: number): void {
    if (this.changes.global) return;
    this.dependents(fileId);
    const names = this.db.db
      .prepare("SELECT lang,name,qname FROM symbols WHERE file_id=? AND kind!='file'")
      .all(fileId) as ResolutionChanges['names'];
    this.changes.names.push(...names);
    const row = this.db.db.prepare('SELECT shape FROM file_shapes WHERE file_id=?').get(fileId) as {
      shape: string;
    } | null;
    const empty = resolutionShape(
      { scopes: [], symbols: [], bindings: [], refs: [], imports: [] },
      new Map(),
    );
    if (!row || (JSON.parse(row.shape) as Shape).environment !== empty.environment)
      this.changes.global = true;
  }
}
