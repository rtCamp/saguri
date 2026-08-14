import { definePack } from '@codegraph/registry';

import grammarPath from '../../../grammars/tree-sitter-python.wasm' with { type: 'file' };

import { extractPython } from './extract.ts';

export default definePack({
  id: 'python',
  name: 'Python',
  description: 'Python: modules, classes, decorators, and scope-aware references.',
  languages: [
    { id: 'python', extensions: ['.py', '.pyi'], grammarPath, extract: extractPython },
  ],
});

export { extractPython } from './extract.ts';
