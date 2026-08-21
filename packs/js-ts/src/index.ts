import { definePack } from '@saguri/registry';

import javascript from '../../../grammars/tree-sitter-javascript.wasm' with { type: 'file' };
import typescript from '../../../grammars/tree-sitter-typescript.wasm' with { type: 'file' };
import tsx from '../../../grammars/tree-sitter-tsx.wasm' with { type: 'file' };

import { JS_BUILTINS, JS_GLOBALS } from './builtins.ts';
import { extractJsTs } from './extract.ts';
import { tsconfigModuleMap } from './tsconfig.ts';

export default definePack({
  id: 'js-ts',
  name: 'JavaScript / TypeScript',
  description: 'JavaScript, TypeScript and JSX: modules, classes, and scope-aware references.',
  languages: [
    // TypeScript is its own adapter rather than folded into JavaScript: the
    // grammars differ, and type annotations are what make a typed receiver
    // resolvable at all.
    { id: 'javascript', extensions: ['.js', '.jsx', '.mjs', '.cjs'], grammarPath: javascript, extract: extractJsTs, builtins: JS_BUILTINS, globals: JS_GLOBALS },
    { id: 'typescript', extensions: ['.ts', '.mts', '.cts'], grammarPath: typescript, extract: extractJsTs, builtins: JS_BUILTINS, globals: JS_GLOBALS },
    { id: 'tsx', extensions: ['.tsx'], grammarPath: tsx, extract: extractJsTs, builtins: JS_BUILTINS, globals: JS_GLOBALS },
  ],
  resolvers: [{ id: 'tsconfig', moduleMap: tsconfigModuleMap }],
});

export { extractJsTs } from './extract.ts';
export { JS_BUILTINS, JS_GLOBALS } from './builtins.ts';
