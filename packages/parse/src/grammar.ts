import type WasmParser from 'web-tree-sitter';
import type NativeParser from 'tree-sitter';
import type { Node } from './types.ts';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

/** Pack-supplied native grammar; the WASM path remains available to embedders. */
export interface NativeGrammar {
  readonly module: string;
  readonly export?: string;
  /** Package binding root relative to its JS entrypoint. Skips optional node-
   * type JSON and generated convenience accessors when only the generic AST
   * interface is needed. Uses the grammar package's own prebuild loader. */
  readonly bindingRoot?: string;
}
export interface LanguageSpec {
  readonly id: string;
  readonly grammarPath: string;
  readonly nativeGrammar?: NativeGrammar;
}
interface TreeHandle {
  readonly rootNode: Node & { readonly hasError: boolean };
  delete(): void;
}
interface ParserHandle {
  parse(source: string): TreeHandle | null;
  delete(): void;
}

let wasm: Promise<typeof WasmParser> | null = null;
const languages = new Map<string, WasmParser.Language>();
async function wasmRuntime(): Promise<typeof WasmParser> {
  return (wasm ??= import('web-tree-sitter').then(async ({ default: Parser }) => {
    await Parser.init();
    return Parser;
  }));
}
export async function loadLanguage(id: string, grammarPath: string): Promise<WasmParser.Language> {
  const cached = languages.get(grammarPath);
  if (cached) return cached;
  const Parser = await wasmRuntime();
  const language = await Parser.Language.load(grammarPath);
  languages.set(grammarPath, language);
  return language;
}

let native: Promise<typeof NativeParser> | null = null;
const nativeLanguages = new Map<string, Promise<NativeParser.Language>>();
const require = createRequire(import.meta.url);
async function nativeLanguage(spec: NativeGrammar): Promise<NativeParser.Language> {
  const key = JSON.stringify(spec);
  let loading = nativeLanguages.get(key);
  if (!loading) {
    const module = spec.bindingRoot
      ? Promise.resolve().then(() => ({
          default: (require('node-gyp-build') as (root: string) => unknown)(
            resolve(dirname(require.resolve(spec.module)), spec.bindingRoot!),
          ),
        }))
      : import(spec.module);
    loading = module.then((module) => {
      const exports = module.default ?? module;
      const language = spec.export ? exports[spec.export] : exports;
      // Extraction uses SyntaxNode's generic child/field/type API. Skip the
      // binding's generated subclasses and convenience getters for every
      // grammar field; they add code and heap that no pack needs.
      return { ...language, nodeTypeInfo: [], nodeSubclasses: undefined };
    });
    nativeLanguages.set(key, loading);
  }
  return loading;
}

/** Reuse a parser per grammar. Native trees are reclaimed by the binding's
 * finalizers; clearing the handle promptly releases their JavaScript owners. */
export class ParserSet {
  readonly #parsers = new Map<string, ParserHandle>();
  static async create(specs: readonly LanguageSpec[]): Promise<ParserSet> {
    const set = new ParserSet();
    try {
      for (const spec of specs) {
        if (spec.nativeGrammar) {
          const Parser = await (native ??= import('tree-sitter').then((module) => module.default));
          let parser: NativeParser | null = new Parser();
          parser.setLanguage(await nativeLanguage(spec.nativeGrammar));
          set.#parsers.set(spec.id, {
            parse(source) {
              if (!parser) throw new Error('parser is closed');
              let tree: NativeParser.Tree | null = parser.parse(source);
              if (!tree) return null;
              return {
                get rootNode() {
                  if (!tree) throw new Error('tree is closed');
                  return tree.rootNode as unknown as TreeHandle['rootNode'];
                },
                delete() {
                  tree = null;
                },
              };
            },
            delete() {
              parser?.reset();
              parser = null;
            },
          });
        } else {
          const Parser = await wasmRuntime();
          const parser = new Parser();
          try {
            parser.setLanguage(await loadLanguage(spec.id, spec.grammarPath));
          } catch (error) {
            parser.delete();
            throw error;
          }
          set.#parsers.set(spec.id, parser as unknown as ParserHandle);
        }
      }
      return set;
    } catch (error) {
      set.close();
      throw error;
    }
  }
  get(id: string): ParserHandle {
    const parser = this.#parsers.get(id);
    if (!parser) throw new Error(`no grammar loaded for language "${id}"`);
    return parser;
  }
  has(id: string): boolean {
    return this.#parsers.has(id);
  }
  close(): void {
    for (const parser of this.#parsers.values()) parser.delete();
    this.#parsers.clear();
  }
}
