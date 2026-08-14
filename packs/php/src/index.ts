import { definePack } from '@codegraph/registry';

// `with { type: 'file' }` yields a path at runtime and embeds the grammar into
// the compiled binary, so the pack stays self-contained and `cg` needs no
// sidecar files on disk.
import grammarPath from '../../../grammars/tree-sitter-php.wasm' with { type: 'file' };

import { extractPhp } from './extract.ts';

export default definePack({
  id: 'php',
  name: 'PHP',
  description: 'PHP language support: namespaces, classes, traits, enums, and scope-aware references.',
  languages: [
    {
      id: 'php',
      extensions: ['.php', '.php5', '.php7', '.phtml', '.inc'],
      grammarPath,
      extract: extractPhp,
    },
  ],
});

export { extractPhp } from './extract.ts';
