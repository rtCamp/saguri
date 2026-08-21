import { definePack } from '@saguri/registry';

// `with { type: 'file' }` yields a path at runtime and embeds the grammar into
// the compiled binary, so the pack stays self-contained and `sgr` needs no
// sidecar files on disk.
import grammarPath from '../../../grammars/tree-sitter-php.wasm' with { type: 'file' };

import { PHP_BUILTINS, PHP_GLOBALS } from './builtins.ts';
import { composerModuleMap } from './composer.ts';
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
      builtins: PHP_BUILTINS,
      globals: PHP_GLOBALS,
    },
  ],
  resolvers: [{ id: 'composer', moduleMap: composerModuleMap }],
});

export { extractPhp } from './extract.ts';
export { PHP_BUILTINS, PHP_GLOBALS } from './builtins.ts';
