import type { Extractor } from '@codegraph/parse';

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
 * check this drifts back into prototype within two frameworks.
 *
 * Capability shapes marked M1/M2 are declared here so the contract is visible,
 * and are implemented in those milestones.
 */

export interface LanguagePack {
  readonly id: string;
  /** File extensions this language claims, lowercase and dot-prefixed. */
  readonly extensions: readonly string[];
  /** Absolute path to the vendored grammar, supplied by the pack via a
   *  `with { type: 'file' }` import so it embeds into the compiled binary.
   *  WASM, not native: two or more Bun workers doing sustained NAPI allocation
   *  panics Bun, and WASM measured fastest in a worker pool regardless. */
  readonly grammarPath: string;
  /** Builds the scope tree, symbols, bindings and refs for one parsed file. */
  readonly extract: Extractor;
}

/** M2: contributes binding sources -- PSR-4 from composer.json, tsconfig paths,
 *  Frappe app layouts. Prototype hardcodes resolution per file extension inside the
 *  parser, so an extension can never supply one. */
export interface ResolverPack {
  readonly id: string;
  readonly resolve?: unknown;
}

/** Non-source inputs: Frappe `hooks.py` and DocType JSON, composer.json,
 *  templates. Prototype's positional pub/sub config structurally cannot express a
 *  Python dict, which is the whole reason this capability exists. */
export interface FileReaderPack {
  readonly id: string;
  readonly match: readonly string[];
  readonly read?: unknown;
}

/** Graph-to-graph analyzer, run after resolution. Reads and writes the database
 *  through a scoped handle; never touches an AST, so it pays none of the parse
 *  cost and can be iterated freely. */
export interface PassPack {
  readonly id: string;
  readonly after?: readonly string[];
  readonly run?: unknown;
}

export interface Pack {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly languages?: readonly LanguagePack[];
  readonly resolvers?: readonly ResolverPack[];
  readonly fileReaders?: readonly FileReaderPack[];
  readonly passes?: readonly PassPack[];
  readonly symbolKinds?: readonly SymbolKind[];
  readonly edgeKinds?: readonly EdgeKind[];
  /** M4: framework-specific MCP tools. */
  readonly mcpTools?: readonly unknown[];
}

export function definePack(pack: Pack): Pack {
  if (!/^[a-z][a-z0-9-]*$/.test(pack.id)) {
    throw new Error(`pack id must be lowercase kebab-case: ${pack.id}`);
  }
  return pack;
}
