import { definePack } from '@codegraph/registry';

import grammarPath from '../../../grammars/tree-sitter-python.wasm' with { type: 'file' };

import { PY_BUILTINS, PY_GLOBALS } from './builtins.ts';
import { extractPython } from './extract.ts';

export default definePack({
  id: 'python',
  name: 'Python',
  description: 'Python: modules, classes, decorators, and scope-aware references.',
  languages: [
    { id: 'python', extensions: ['.py', '.pyi'], grammarPath, extract: extractPython, builtins: PY_BUILTINS, globals: PY_GLOBALS },
  ],
});

export { extractPython } from './extract.ts';
export { PY_BUILTINS, PY_GLOBALS } from './builtins.ts';
