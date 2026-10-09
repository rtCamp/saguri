import { fileURLToPath } from 'node:url';
import { definePack } from '@saguri/registry';

const grammarPath = fileURLToPath(new URL('../../../grammars/tree-sitter-python.wasm', import.meta.url));

import { PY_BUILTINS, PY_GLOBALS } from './builtins.ts';
import { PYTHON_INTERNAL, PYTHON_STDLIB_MODULES } from './builtins.generated.ts';
import { extractPython } from './extract.ts';
import { pythonModuleMap } from './packages.ts';

export default definePack({
  id: 'python',
  name: 'Python',
  description: 'Python: modules, classes, decorators, and scope-aware references.',
  languages: [
    { id: 'python', extensions: ['.py', '.pyi'], grammarPath, extract: extractPython, builtins: [...PY_BUILTINS, ...PYTHON_INTERNAL],
      // A call on `os` or `json` is a call on the standard library, and the
      // receiver is what says so.
      globals: [...PY_GLOBALS, ...PYTHON_STDLIB_MODULES] },
  ],
  resolvers: [{ id: 'packages', moduleMap: pythonModuleMap }],
});

export { extractPython } from './extract.ts';
export { PY_BUILTINS, PY_GLOBALS } from './builtins.ts';
export { PYTHON_INTERNAL, PYTHON_STDLIB_MODULES } from './builtins.generated.ts';
