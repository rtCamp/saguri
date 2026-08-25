import { definePack } from '@saguri/registry';

import javascript from '../../../grammars/tree-sitter-javascript.wasm' with { type: 'file' };
import typescript from '../../../grammars/tree-sitter-typescript.wasm' with { type: 'file' };
import tsx from '../../../grammars/tree-sitter-tsx.wasm' with { type: 'file' };

import { JS_BUILTINS, JS_GLOBALS } from './builtins.ts';
import { JS_RUNTIME_GLOBALS } from './builtins.generated.ts';
import { extractJsTs } from './extract.ts';
import { tsconfigModuleMap } from './tsconfig.ts';
import { workspaceModuleMap } from './workspaces.ts';

export default definePack({
  id: 'js-ts',
  name: 'JavaScript / TypeScript',
  description: 'JavaScript, TypeScript and JSX: modules, classes, and scope-aware references.',
  // The curated lists first -- they carry `document`, `window` and the
  // ubiquitous libraries a runtime cannot report -- then whatever the runtime
  // itself calls a global.
  languages: [
    // TypeScript is its own adapter rather than folded into JavaScript: the
    // grammars differ, and type annotations are what make a typed receiver
    // resolvable at all.
    { id: 'javascript', extensions: ['.js', '.jsx', '.mjs', '.cjs'], grammarPath: javascript, extract: extractJsTs, builtins: [...JS_BUILTINS, ...JS_RUNTIME_GLOBALS], globals: [...JS_GLOBALS, ...JS_RUNTIME_GLOBALS] },
    { id: 'typescript', extensions: ['.ts', '.mts', '.cts'], grammarPath: typescript, extract: extractJsTs, builtins: [...JS_BUILTINS, ...JS_RUNTIME_GLOBALS], globals: [...JS_GLOBALS, ...JS_RUNTIME_GLOBALS] },
    { id: 'tsx', extensions: ['.tsx'], grammarPath: tsx, extract: extractJsTs, builtins: [...JS_BUILTINS, ...JS_RUNTIME_GLOBALS], globals: [...JS_GLOBALS, ...JS_RUNTIME_GLOBALS] },
  ],
  resolvers: [
    { id: 'tsconfig', moduleMap: tsconfigModuleMap },
    { id: 'workspaces', moduleMap: workspaceModuleMap },
  ],
});

export { extractJsTs } from './extract.ts';
export { JS_BUILTINS, JS_GLOBALS } from './builtins.ts';
export { JS_RUNTIME_GLOBALS } from './builtins.generated.ts';
