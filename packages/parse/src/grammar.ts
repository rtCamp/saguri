import Parser from 'web-tree-sitter';

/**
 * Grammar loading.
 *
 * WASM rather than native bindings, for a measured reason: two or more Bun
 * Workers doing sustained NAPI allocation panics Bun itself
 * (`NAPI FATAL ERROR: napi_create_object`) — a process crash, not a catchable
 * error. WASM is 17% slower single-threaded and the fastest option in a pool.
 *
 * `web-tree-sitter` is pinned: 0.26 rejects grammars built for the 0.24 ABI
 * outright. Upgrading means rebuilding every vendored grammar in lockstep.
 */

let initialised: Promise<void> | null = null;

async function ensureInit(): Promise<void> {
  initialised ??= Parser.init();
  await initialised;
}

const languages = new Map<string, Parser.Language>();

export async function loadLanguage(id: string, grammarPath: string): Promise<Parser.Language> {
  await ensureInit();
  const cached = languages.get(id);
  if (cached) return cached;

  const language = await Parser.Language.load(grammarPath);
  languages.set(id, language);
  return language;
}

export interface LanguageSpec {
  readonly id: string;
  readonly grammarPath: string;
}

/** One parser per language. Reused across files -- constructing a Parser is
 *  cheap but grammar loading is not. */
export class ParserSet {
  readonly #parsers = new Map<string, Parser>();

  static async create(specs: readonly LanguageSpec[]): Promise<ParserSet> {
    const set = new ParserSet();
    for (const spec of specs) {
      const language = await loadLanguage(spec.id, spec.grammarPath);
      const parser = new Parser();
      parser.setLanguage(language);
      set.#parsers.set(spec.id, parser);
    }
    return set;
  }

  get(languageId: string): Parser {
    const parser = this.#parsers.get(languageId);
    if (!parser) throw new Error(`no grammar loaded for language "${languageId}"`);
    return parser;
  }

  has(languageId: string): boolean {
    return this.#parsers.has(languageId);
  }
}
