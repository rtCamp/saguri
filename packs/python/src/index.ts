import { fileURLToPath } from 'node:url';
import { definePack } from '@saguri/registry';

const grammarPath = fileURLToPath(new URL('../../../grammars/tree-sitter-python.wasm', import.meta.url));

import { PY_BUILTINS, PY_GLOBALS } from './builtins.ts';
import { PYTHON_INTERNAL, PYTHON_STDLIB_MODULES } from './builtins.generated.ts';
import { lazyExtractor } from '../../support/src/extractor.ts';
export const extractPython = lazyExtractor(
  new URL(import.meta.url.endsWith('.ts') ? './extract.ts' : './extract.js', import.meta.url),
  'extractPython',
);
import { pythonModuleMap } from './packages.ts';
import { runModuleAliasPass } from './modules.ts';

export default definePack({
  id: 'python',
  name: 'Python',
  description: 'Python: modules, classes, decorators, and scope-aware references.',
  languages: [
    {
      id: 'python',
      extensions: ['.py', '.pyi'],
      grammarPath,
      nativeGrammar: { bindingRoot: '../..', module: 'tree-sitter-python' },
      extract: extractPython,
      builtins: [...PY_BUILTINS, ...PYTHON_INTERNAL],
      // A call on `os` or `json` is a call on the standard library, and the
      // receiver is what says so.
      globals: [...PY_GLOBALS, ...PYTHON_STDLIB_MODULES],
    },
  ],
  resolvers: [{ id: 'packages', moduleMap: pythonModuleMap }],
  passes: [
    {
      id: 'python:modules',
      run: ((context: { db: import('@saguri/core').GraphDb }) => runModuleAliasPass(context.db)) as never,
    },
  ],
});

export { PY_BUILTINS, PY_GLOBALS } from './builtins.ts';
export { PYTHON_INTERNAL, PYTHON_STDLIB_MODULES } from './builtins.generated.ts';
