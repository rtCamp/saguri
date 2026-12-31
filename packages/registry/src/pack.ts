import type { Extractor, NativeGrammar } from '@saguri/parse';

import type { EdgeKind, SymbolKind } from './kinds.ts';

/**
 * The pack contract.
 *
 * This is an INTERNAL seam, not a public plugin API. Every pack ships in this
 * repo under `packs/` and is compiled into the binary. There is deliberately no
 * apiVersion negotiation, no sandbox, and no runtime discovery -- packs are
 * ordinary workspace TypeScript and can be refactored freely.
 *
 * The seam exists for exactly one reason: adding the next language or framework
 * should be writing one self-contained module, not editing eleven files across
 * core. CI enforces that (see `scripts/check-pack-isolation.ts`); without the
 * check, framework knowledge leaks back into core within two frameworks.
 *
 * Capability shapes marked M1/M2 are declared here so the contract is visible,
 * and are implemented in those milestones.
 */

export interface LanguagePack {
  readonly id: string;
  /** File extensions this language claims, lowercase and dot-prefixed. */
  readonly extensions: readonly string[];
  /** Vendored WASM grammar for callers that opt out of the native descriptor. */
  readonly grammarPath: string;
  /** Node binding avoids WASM optimizing-compiler memory spikes. */
  readonly nativeGrammar?: NativeGrammar;
  /** Builds the scope tree, symbols, bindings and refs for one parsed file. */
  readonly extract: Extractor;
  /**
   * For a file that embeds this language in another (a `.vue` single-file
   * component's `<script>`): returns the source with everything that is not
   * this language blanked out. It must keep the length and every newline, so
   * offsets and lines still point into the real file.
   */
  readonly prepare?: (source: string) => string;
  /**
   * Names defined by the language itself, not by the repository.
   *
   * Without this, `sprintf` and `isset` count as resolution failures, which
   * makes a coverage number meaningless: most of what a resolver "misses" is
   * the standard library, and the genuinely-unknown residue is what actually
   * needs work. Not exhaustive by design -- an unlisted builtin is reported as
   * unknown, which is the safe direction to be wrong in.
   */
  readonly builtins?: readonly string[];
  /**
   * Receiver names belonging to the runtime or a ubiquitous external library
   * (`Math`, `document`, `$`, `_`). A call on one of these is external, not a
   * gap in the index.
   */
  readonly globals?: readonly string[];
}

/**
 * One first-party module prefix, as the repository's own configuration declares
 * it: composer.json's `autoload.psr-4`, tsconfig's `compilerOptions.paths`.
 */
export interface ModuleMapping {
  /** Prefix as an import specifier writes it: `App\\`, `@/`, `~/components/`. */
  readonly prefix: string;
  /** Repo-relative directory it names, e.g. `src/`. */
  readonly directory: string;
  /** Repo-relative subtree whose configuration declared this mapping. */
  readonly sourceRoot?: string;
}

/**
 * Contributes binding sources: PSR-4 from composer.json, tsconfig paths.
 *
 * Hardcoding resolution per file extension inside the parser would mean an
 * extension can never supply one -- and PHP `use Foo\Bar` would never resolve.
 *
 * The capability is deliberately *data*, not a resolver function: a pack reads
 * the repository's configuration and says which prefixes name first-party
 * directories. Everything the resolver does with that -- deciding a specifier
 * is not a dependency, finding the file a module names -- is then one
 * implementation rather than one per language.
 */
export interface ResolverPack {
  readonly id: string;
  /** Code files the map is read from. A change to one links the whole repository again. */
  readonly inputs?: readonly string[];
  readonly moduleMap?: (root: string) => Promise<readonly ModuleMapping[]> | readonly ModuleMapping[];
}

/** Non-source inputs: Frappe `hooks.py` and DocType JSON, composer.json,
 *  templates. A positional pub/sub config structurally cannot express a
 *  Python dict, which is the whole reason this capability exists. */
export interface FileReaderPack {
  readonly id: string;
  /** Glob-ish patterns, matched against repo-relative paths. `*` matches within
   *  a segment, `**` across segments. Matched files are recorded in the index
   *  (with no language) so a pass can find and read them. */
  readonly match: readonly string[];
  /** Header candidates to read for inventory even when indexing is disabled.
   * Only the first 8 KiB are observed; these are not graph/source inputs. */
  readonly inventoryMatch?: readonly string[];
}

/**
 * Where a file's code comes from, relative to the repository being indexed.
 *
 * Not a property of a name: `wp_insert_post` is platform code when you index a
 * plugin and first-party code when you index WordPress itself. The same reasoning
 * that made the dependency tier work -- a bare `fastapi.testclient` import inside
 * fastapi is first-party -- applies here, so this is computed per index from the
 * file tree, never baked into a symbol list.
 *
 * What it buys is a boundary. "Who calls this" is a different question inside
 * your own code than it is four levels into the framework, and an agent that
 * cannot tell them apart reads the wrong code with confidence.
 */
export type Provenance = 'first_party' | 'third_party' | 'platform' | 'generated' | 'test';

/** Every provenance value, for validating rules and query filters. */
export const PROVENANCES: readonly Provenance[] = [
  'first_party',
  'third_party',
  'platform',
  'generated',
  'test',
];

export interface ProvenanceRule {
  /** Glob-ish, matched against repo-relative paths: `*` within a segment, `**` across. */
  readonly pattern: string;
  readonly provenance: Provenance;
  /** False omits this file's code from the graph; omitted means true.
   * The last matching rule controls both ownership and indexing. */
  readonly index?: boolean;
  /** Why, for the `sgr doctor` output and for anyone reading the rule later. */
  readonly why?: string;
}

/**
 * Declarations of the platform a repository runs on, for when the platform is
 * not in the tree.
 *
 * A plugin calls hundreds of the platform's functions and the index holds none
 * of them, so without this every such call counts as a blind spot and a trace
 * stops there without saying why. The resolver marks what the catalog names and
 * links each call to a leaf node; it never outranks a declaration in the tree.
 * Names only: no bodies, no docs.
 */
export interface PlatformCatalog {
  /** Stable id, used in leaf node ids: `platform:<id>:<qname>`. */
  readonly id: string;
  /** Human label, e.g. the platform's name. */
  readonly label: string;
  /** The language whose files call into it. */
  readonly language: string;
  /** Catalog version; part of the pipeline stamp. */
  readonly version: string;
  /** Function names only code written for this platform calls. The catalog
   *  applies to an index that references one of them. */
  readonly markers: readonly string[];
  /** Name -> `function` | `class` | `interface` | `trait`. Loaded on first use. */
  readonly declarations: () => ReadonlyMap<string, string>;
  /** Global variables the platform sets -> the class each one holds. */
  readonly globals?: Readonly<Record<string, string>>;
  /** Folders whose children are separate packages, such as `plugins`. */
  readonly packageDirs?: readonly string[];
}

/**
 * Graph-to-graph analyzer, run after resolution.
 *
 * A pass reads and writes the database and never touches an AST, so it pays
 * none of the parse cost and can be iterated on freely. This is what makes
 * framework semantics tractable: literal call arguments are already stored on
 * each reference by the language pack, so a framework pass can resolve
 * `add_action('init', 'boot')` without re-parsing anything.
 */
export interface PassResult {
  entities: number;
  edges: number;
  /** Things the pass could not resolve, surfaced rather than swallowed. */
  notes?: string[];
}

export interface PassContext {
  /** The open database. Typed loosely so the registry does not depend on core. */
  readonly db: { db: unknown };
  /** Repository root, for packs that must read non-source files such as
   *  configuration or schema definitions. */
  readonly root: string;
}

export interface PassPack {
  readonly id: string;
  /** Pass ids that must run before this one. */
  readonly after?: readonly string[];
  readonly inputs?: readonly string[];
  readonly run: (context: never) => PassResult | Promise<PassResult>;
}

/**
 * Agent-facing vocabulary contributed by a pack.
 *
 * Tool descriptions are better with concrete examples -- an agent reads
 * `e.g. "post_type"` far better than an abstract noun. But those examples are
 * framework knowledge, so core cannot hold them: the pack supplies them and the
 * MCP layer interpolates. Caught by the pack-isolation check, which is the
 * check earning its keep.
 */
export interface PackVocabulary {
  /** Framework name as it appears in the entities table, e.g. `wordpress`. */
  readonly framework: string;
  /** Human label, e.g. `WordPress`. */
  readonly label: string;
  /** Representative entity kinds, for tool documentation. */
  readonly entityKinds: readonly string[];
  /** A representative hook name, for tool documentation. */
  readonly hookExample?: string;
  /** One line describing what this pack lets an agent do. */
  readonly guidance?: string;
}

export interface Pack {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly languages?: readonly LanguagePack[];
  readonly resolvers?: readonly ResolverPack[];
  readonly fileReaders?: readonly FileReaderPack[];
  /**
   * Path rules saying which code in the tree is not this repository's own.
   *
   * Framework knowledge, so a pack owns it: only the WordPress pack knows that
   * `wp-includes/SimplePie` is a vendored library and `wp-includes/blocks` is
   * not. Later rules override earlier ones, so a pack states the broad rule
   * first and its exceptions after.
   */
  readonly provenance?: readonly ProvenanceRule[];
  readonly provenanceForRoot?: (root: string) => readonly ProvenanceRule[];
  /** Platform declarations for code written against a platform not in the tree. */
  readonly platforms?: readonly PlatformCatalog[];
  readonly passes?: readonly PassPack[];
  readonly symbolKinds?: readonly SymbolKind[];
  readonly edgeKinds?: readonly EdgeKind[];
  /** Framework words the tool descriptions are built from. */
  readonly vocabulary?: PackVocabulary;
}

export function definePack(pack: Pack): Pack {
  if (!/^[a-z][a-z0-9-]*$/.test(pack.id)) {
    throw new Error(`pack id must be lowercase kebab-case: ${pack.id}`);
  }
  return pack;
}
