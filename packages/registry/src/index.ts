import { CORE_EDGE_KINDS, CORE_SYMBOL_KINDS, type EdgeKind, type SymbolKind } from './kinds.ts';
import type { LanguagePack, ModuleMapping, Pack, PlatformCatalog, ProvenanceRule } from './pack.ts';

export { definePack, PROVENANCES } from './pack.ts';
export { CORE_EDGE_KINDS, CORE_SYMBOL_KINDS } from './kinds.ts';
export type { EdgeKind, SymbolKind } from './kinds.ts';
export type {
  Pack,
  LanguagePack,
  ResolverPack,
  FileReaderPack,
  PassPack,
  PackVocabulary,
  PassResult,
  ModuleMapping,
  Provenance,
  ProvenanceRule,
  PlatformCatalog,
} from './pack.ts';

/**
 * The static pack registry.
 *
 * Packs are registered at build time from `packs/`. THIS FILE and `packs.ts`
 * are the only places core is allowed to know a pack exists -- adding a pack
 * must otherwise touch nothing outside `packs/<name>/`.
 */
export class Registry {
  readonly #packs = new Map<string, Pack>();
  readonly #edgeKinds = new Map<string, EdgeKind>();
  readonly #symbolKinds = new Map<string, SymbolKind>();
  readonly #byExtension = new Map<string, LanguagePack>();

  constructor(packs: readonly Pack[] = []) {
    for (const kind of CORE_EDGE_KINDS) this.#edgeKinds.set(kind.id, kind);
    for (const kind of CORE_SYMBOL_KINDS) this.#symbolKinds.set(kind.id, kind);
    for (const pack of packs) this.register(pack);
  }

  register(pack: Pack): void {
    if (this.#packs.has(pack.id)) throw new Error(`duplicate pack id: ${pack.id}`);
    this.#packs.set(pack.id, pack);

    for (const kind of pack.edgeKinds ?? []) {
      const existing = this.#edgeKinds.get(kind.id);
      if (existing) throw new Error(`pack "${pack.id}" redefines edge kind "${kind.id}"`);
      this.#edgeKinds.set(kind.id, kind);
    }
    for (const kind of pack.symbolKinds ?? []) {
      const existing = this.#symbolKinds.get(kind.id);
      if (existing) throw new Error(`pack "${pack.id}" redefines symbol kind "${kind.id}"`);
      this.#symbolKinds.set(kind.id, kind);
    }
    for (const language of pack.languages ?? []) {
      for (const ext of language.extensions) {
        const claimed = this.#byExtension.get(ext);
        if (claimed) {
          // A later pack must not silently take over an extension that a
          // language already claimed. Fail loudly instead.
          throw new Error(`pack "${pack.id}" claims "${ext}", already claimed by language "${claimed.id}"`);
        }
        this.#byExtension.set(ext, language);
      }
    }
  }

  packs(): readonly Pack[] {
    return [...this.#packs.values()];
  }

  languageForPath(path: string): LanguagePack | null {
    const dot = path.lastIndexOf('.');
    if (dot < 0) return null;
    return this.#byExtension.get(path.slice(dot).toLowerCase()) ?? null;
  }

  extensions(): readonly string[] {
    return [...this.#byExtension.keys()];
  }

  edgeKind(id: string): EdgeKind | null {
    return this.#edgeKinds.get(id) ?? null;
  }

  edgeKinds(): readonly EdgeKind[] {
    return [...this.#edgeKinds.values()];
  }

  symbolKind(id: string): SymbolKind | null {
    return this.#symbolKinds.get(id) ?? null;
  }

  symbolKinds(): readonly SymbolKind[] {
    return [...this.#symbolKinds.values()];
  }

  /**
   * Path rules for which code in the tree is not this repository's own.
   *
   * In pack registration order, and a later rule overrides an earlier one -- so a
   * pack states its broad rule first and its exceptions after it.
   */
  provenanceRules(root?: string): ProvenanceRule[] {
    return this.packs().flatMap((pack) =>
      root && pack.provenanceForRoot ? pack.provenanceForRoot(root) : (pack.provenance ?? []),
    );
  }

  /**
   * First-party module prefixes, gathered from every resolver pack.
   *
   * Each pack reads the repository's own configuration -- composer.json,
   * tsconfig.json -- so an aliased first-party import stops looking like a
   * dependency. A pack that cannot read its config file contributes nothing
   * rather than failing the index.
   */
  async moduleMap(root: string): Promise<ModuleMapping[]> {
    const out: ModuleMapping[] = [];
    for (const pack of this.packs()) {
      for (const resolver of pack.resolvers ?? []) {
        if (!resolver.moduleMap) continue;
        out.push(...(await resolver.moduleMap(root)));
      }
    }
    return out;
  }

  /**
   * Per-language global receiver names, for the resolver.
   *
   * The same data as `vocabularyByLanguage`, narrowed to what resolution needs:
   * a call on `Math` or `$` is external, and knowing that one step earlier stops
   * a guess rather than explaining one afterwards.
   */
  runtimeGlobals(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const pack of this.packs()) {
      for (const language of pack.languages ?? []) {
        out.set(language.id, new Set(language.globals ?? []));
      }
    }
    return out;
  }

  /**
   * Per-language builtin *and* global names, for the resolver's candidate rung.
   *
   * Both lists answer the same question there: is this name the language's own?
   * A bare `substr` is PHP's and a bare `$` is jQuery's, and neither should be
   * handed a candidate list because some class in the repository declares one.
   */
  languageVocabulary(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const pack of this.packs()) {
      for (const language of pack.languages ?? []) {
        out.set(language.id, new Set([...(language.builtins ?? []), ...(language.globals ?? [])]));
      }
    }
    return out;
  }

  /** Per-language builtin and global names, for classifying unresolved refs. */
  vocabularyByLanguage(): Map<string, { builtins: Set<string>; globals: Set<string> }> {
    const out = new Map<string, { builtins: Set<string>; globals: Set<string> }>();
    for (const pack of this.packs()) {
      for (const language of pack.languages ?? []) {
        out.set(language.id, {
          builtins: new Set(language.builtins ?? []),
          globals: new Set(language.globals ?? []),
        });
      }
    }
    return out;
  }

  /**
   * Which languages may resolve into each other, keyed by language id.
   *
   * Languages contributed by the same pack share a group, because that is what
   * a pack asserts by shipping them together: a TypeScript file legitimately
   * references a symbol declared in a JavaScript one. Nothing else does -- a
   * PHP `User` and a Python `User` are unrelated names that happen to match.
   *
   * Derived from pack membership rather than a hardcoded family list, so core
   * never has to know that `.ts` and `.js` are related.
   */
  languageInterop(): Map<string, string> {
    const out = new Map<string, string>();
    for (const pack of this.packs()) {
      for (const language of pack.languages ?? []) out.set(language.id, pack.id);
    }
    return out;
  }

  /** Platform catalogs from every pack, for the resolver. */
  platforms(): readonly PlatformCatalog[] {
    return this.packs().flatMap((p) => p.platforms ?? []);
  }

  /** Non-source file patterns packs want recorded, e.g. schema or config. */
  fileReaderPatterns(): readonly string[] {
    return this.packs().flatMap((p) => (p.fileReaders ?? []).flatMap((r) => r.match));
  }

  inventoryReaderPatterns(): readonly string[] {
    return this.packs().flatMap((p) => (p.fileReaders ?? []).flatMap((r) => r.inventoryMatch ?? []));
  }

  /** Framework vocabulary contributed by packs, for agent-facing text. */
  vocabularies(): readonly NonNullable<Pack['vocabulary']>[] {
    return this.packs().flatMap((p) => (p.vocabulary ? [p.vocabulary] : []));
  }

  /** Write-time validation: an unregistered kind is a bug in a pack, not data. */
  assertEdgeKind(id: string): void {
    if (!this.#edgeKinds.has(id)) throw new Error(`unregistered edge kind: "${id}"`);
  }

  assertSymbolKind(id: string): void {
    if (!this.#symbolKinds.has(id)) throw new Error(`unregistered symbol kind: "${id}"`);
  }
}
