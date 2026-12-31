import { fileURLToPath } from 'node:url';
import { definePack } from '@saguri/registry';

const javascript = fileURLToPath(new URL('../../../grammars/tree-sitter-javascript.wasm', import.meta.url));
const typescript = fileURLToPath(new URL('../../../grammars/tree-sitter-typescript.wasm', import.meta.url));
const tsx = fileURLToPath(new URL('../../../grammars/tree-sitter-tsx.wasm', import.meta.url));

import { JS_BUILTINS, JS_GLOBALS } from './builtins.ts';
import { JS_RUNTIME_GLOBALS } from './builtins.generated.ts';
import { lazyExtractor } from '../../support/src/extractor.ts';
export const extractJsTs = lazyExtractor(
  new URL(import.meta.url.endsWith('.ts') ? './extract.ts' : './extract.js', import.meta.url),
  'extractJsTs',
);
import { tsconfigModuleMap, VITE_CONFIG, viteModuleMap } from './tsconfig.ts';
import { workspaceModuleMap } from './workspaces.ts';
import { documentationAssets } from './generated.ts';
import { runVueComponentPass, vueScript } from './vue.ts';

export default definePack({
  id: 'js-ts',
  name: 'JavaScript / TypeScript',
  description: 'JavaScript, TypeScript and JSX: modules, classes, and scope-aware references.',
  provenanceForRoot: documentationAssets,
  // The curated lists first -- they carry `document`, `window` and the
  // ubiquitous libraries a runtime cannot report -- then whatever the runtime
  // itself calls a global.
  languages: [
    // TypeScript is its own adapter rather than folded into JavaScript: the
    // grammars differ, and type annotations are what make a typed receiver
    // resolvable at all.
    {
      id: 'javascript',
      extensions: ['.js', '.jsx', '.mjs', '.cjs'],
      grammarPath: javascript,
      nativeGrammar: { bindingRoot: '../..', module: 'tree-sitter-javascript' },
      extract: extractJsTs,
      builtins: [...JS_BUILTINS, ...JS_RUNTIME_GLOBALS],
      globals: [...JS_GLOBALS, ...JS_RUNTIME_GLOBALS],
    },
    {
      id: 'typescript',
      extensions: ['.ts', '.mts', '.cts'],
      grammarPath: typescript,
      nativeGrammar: { bindingRoot: '../..', module: 'tree-sitter-typescript', export: 'typescript' },
      extract: extractJsTs,
      builtins: [...JS_BUILTINS, ...JS_RUNTIME_GLOBALS],
      globals: [...JS_GLOBALS, ...JS_RUNTIME_GLOBALS],
    },
    {
      id: 'tsx',
      extensions: ['.tsx'],
      grammarPath: tsx,
      nativeGrammar: { bindingRoot: '../..', module: 'tree-sitter-typescript', export: 'tsx' },
      extract: extractJsTs,
      builtins: [...JS_BUILTINS, ...JS_RUNTIME_GLOBALS],
      globals: [...JS_GLOBALS, ...JS_RUNTIME_GLOBALS],
    },
    // A Vue single-file component: its <script> blocks, read as TypeScript in place.
    {
      id: 'vue',
      extensions: ['.vue'],
      grammarPath: typescript,
      nativeGrammar: { bindingRoot: '../..', module: 'tree-sitter-typescript', export: 'typescript' },
      prepare: vueScript,
      extract: extractJsTs,
      builtins: [...JS_BUILTINS, ...JS_RUNTIME_GLOBALS],
      globals: [...JS_GLOBALS, ...JS_RUNTIME_GLOBALS],
    },
  ],
  resolvers: [
    { id: 'tsconfig', moduleMap: tsconfigModuleMap },
    { id: 'vite', inputs: [`**/${VITE_CONFIG}`], moduleMap: viteModuleMap },
    { id: 'workspaces', moduleMap: workspaceModuleMap },
  ],
  passes: [
    {
      id: 'js-ts:vue-components',
      run: ((context: { db: import('@saguri/core').GraphDb }) => runVueComponentPass(context.db)) as never,
    },
  ],
});

export { JS_BUILTINS, JS_GLOBALS } from './builtins.ts';
export { JS_RUNTIME_GLOBALS } from './builtins.generated.ts';
