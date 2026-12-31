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
import {
  CALLBACK,
  CLOSURE,
  CONSTRUCTS,
  LOADS,
  VIRTUAL,
  runCallbackPass,
  runClosurePass,
  runLoaderPass,
  runSingletonPass,
  runVirtualPass,
} from './loaders.ts';
export const extractPhp = lazyExtractor(
  new URL(import.meta.url.endsWith('.ts') ? './extract.ts' : './extract.js', import.meta.url),
  'extractPhp',
);

export default definePack({
  id: 'php',
  name: 'PHP',
  description: 'PHP language support: namespaces, classes, traits, enums, and scope-aware references.',
  languages: [
    {
      id: 'php',
      extensions: ['.php', '.php5', '.php7', '.phtml', '.inc'],
      grammarPath,
      nativeGrammar: { module: 'tree-sitter-php', bindingRoot: '../..', export: 'php' },
      extract: extractPhp,
      // The hand-written list first, then everything the interpreter itself
      // reports. Both, because the curated one carries names the interpreter on
      // one machine may not have compiled in.
      builtins: [...PHP_BUILTINS, ...PHP_INTERNAL],
      globals: PHP_GLOBALS,
    },
  ],
  resolvers: [{ id: 'composer', moduleMap: composerModuleMap }],
  passes: [
    {
      id: 'php:loaders',
      run: ((context: { db: import('@saguri/core').GraphDb }) => {
        const result = runLoaderPass(context.db);
        return {
          ...result,
          virtual: runVirtualPass(context.db),
          closures: runClosurePass(context.db),
          callbacks: runCallbackPass(context.db),
          singletons: runSingletonPass(context.db),
        };
      }) as never,
    },
  ],
  edgeKinds: [
    {
      id: LOADS,
      label: 'loads',
      weight: 8,
      control: true,
      color: '#7c3aed',
      description: 'Hands a listed class to a loader that calls its interface method.',
    },
    {
      id: VIRTUAL,
      label: 'may dispatch to',
      weight: 6,
      control: true,
      role: 'calls',
      color: '#7c3aed',
      description: 'A call on an untyped receiver that reaches one method of a single override family.',
    },
    {
      id: CALLBACK,
      label: 'passes as callback',
      weight: 6,
      control: true,
      role: 'calls',
      color: '#7c3aed',
      description: 'Hands one of its methods to a function as a callable.',
    },
    {
      id: CLOSURE,
      label: 'defines closure',
      weight: 6,
      control: true,
      role: 'calls',
      color: '#7c3aed',
      description: 'A closure written in a method, run when the method hands it on.',
    },
    {
      id: CONSTRUCTS,
      label: 'constructs through',
      weight: 8,
      control: true,
      role: 'calls',
      color: '#7c3aed',
      description: 'Calls a shared static method that creates the class it is called on.',
    },
  ],
});

export { PHP_BUILTINS, PHP_GLOBALS } from './builtins.ts';
export { PHP_INTERNAL } from './builtins.generated.ts';
