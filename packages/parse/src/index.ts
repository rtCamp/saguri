export { parseDoc, docDrift, type DocFields } from './docs.ts';
import { fileContentHash } from '@saguri/core';
export { ParserPool, type ParserPoolOptions } from './pool.ts';
import { ParserSet, type LanguageSpec } from './grammar.ts';
import { emptyResult, type ExtractResult, type Extractor, type Node } from './types.ts';

export { loadLanguage, ParserSet, type LanguageSpec, type NativeGrammar } from './grammar.ts';
export * from './walk.ts';
export * from './types.ts';

export interface ParseRequest {
  path: string;
  source: string;
  languageId: string;
}

export interface ParseOutcome {
  path: string;
  languageId: string;
  result: ExtractResult;
  /** Tree-sitter recovers from syntax errors rather than failing, so a file
   *  with errors still yields partial data. Recorded, never silently ignored. */
  hasErrors: boolean;
  ms: number;
}

/**
 * Parses and extracts, one file at a time.
 *
 * Extraction is a pure function of file content, which is what lets the pool
 * shard by file and the indexer cache by content hash.
 */
export class FileParser {
  readonly #parsers: ParserSet;
  readonly #extractors: Map<string, Extractor>;

  private constructor(parsers: ParserSet, extractors: Map<string, Extractor>) {
    this.#parsers = parsers;
    this.#extractors = extractors;
  }

  static async create(languages: readonly (LanguageSpec & { extract: Extractor })[]): Promise<FileParser> {
    const parsers = await ParserSet.create(languages);
    const extractors = new Map(languages.map((l) => [l.id, l.extract]));
    return new FileParser(parsers, extractors);
  }
  close(): void {
    this.#parsers.close();
  }

  /**
   * Parse and hand the root node to a callback, disposing the tree afterwards.
   *
   * For packs that need the syntax tree for something other than extraction --
   * reading a framework's configuration file, for instance. Scoped rather than
   * returned so a pack can never leak WASM tree memory.
   */
  withTree<T>(request: ParseRequest, fn: (root: Node) => T): T | null {
    const parser = this.#parsers.get(request.languageId);
    const tree = parser.parse(request.source);
    if (!tree) return null;
    try {
      return fn(tree.rootNode as unknown as Node);
    } finally {
      tree.delete();
    }
  }

  parse(request: ParseRequest): ParseOutcome {
    const started = performance.now();
    const parser = this.#parsers.get(request.languageId);
    const extractor = this.#extractors.get(request.languageId);
    if (!extractor) throw new Error(`no extractor for language "${request.languageId}"`);

    const tree = parser.parse(request.source);
    if (!tree) {
      return {
        path: request.path,
        languageId: request.languageId,
        result: { ...emptyResult(), warnings: ['parser returned no tree'] },
        hasErrors: true,
        ms: performance.now() - started,
      };
    }

    try {
      const root = tree.rootNode as unknown as Node;
      const result = extractor({ path: request.path, source: request.source, root });
      for (const symbol of result.symbols)
        symbol.meta = {
          ...symbol.meta,
          contentHash: fileContentHash(request.source.slice(symbol.offStart, symbol.offEnd)),
        };
      return {
        path: request.path,
        languageId: request.languageId,
        result,
        hasErrors: tree.rootNode.hasError,
        ms: performance.now() - started,
      };
    } finally {
      // WASM trees hold linear memory that GC will not reclaim promptly.
      tree.delete();
    }
  }
}
