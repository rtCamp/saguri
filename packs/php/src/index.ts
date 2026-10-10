import { fileURLToPath } from 'node:url';
import { definePack } from '@saguri/registry';

// `with { type: 'file' }` yields a path at runtime and embeds the grammar into
// the compiled binary, so the pack stays self-contained and `sgr` needs no
// sidecar files on disk.
const grammarPath = fileURLToPath(new URL('../../../grammars/tree-sitter-php.wasm', import.meta.url));

import { PHP_BUILTINS, PHP_GLOBALS } from './builtins.ts';
import { PHP_INTERNAL } from './builtins.generated.ts';
import { composerModuleMap } from './composer.ts';
import { lazyExtractor } from '../../support/src/extractor.ts';
export const extractPhp=lazyExtractor(new URL(import.meta.url.endsWith('.ts')?'./extract.ts':'./extract.js',import.meta.url),'extractPhp');

export default definePack({
  id: 'php',
  name: 'PHP',
  description: 'PHP language support: namespaces, classes, traits, enums, and scope-aware references.',
  languages: [
    {
      id: 'php',
      extensions: ['.php', '.php5', '.php7', '.phtml', '.inc'],
      grammarPath,
      nativeGrammar: {module: 'tree-sitter-php',bindingRoot:'../..',export: 'php'},
      extract: extractPhp,
      // The hand-written list first, then everything the interpreter itself
      // reports. Both, because the curated one carries names the interpreter on
      // one machine may not have compiled in.
      builtins: [...PHP_BUILTINS, ...PHP_INTERNAL],
      globals: PHP_GLOBALS,
    },
  ],
  resolvers: [{ id: 'composer', moduleMap: composerModuleMap }],
});


export { PHP_BUILTINS, PHP_GLOBALS } from './builtins.ts';
export { PHP_INTERNAL } from './builtins.generated.ts';
