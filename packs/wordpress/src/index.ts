import { definePack } from '@codegraph/registry';
import type { GraphDb } from '@codegraph/core';

import { runHookPass } from './hooks.ts';

/**
 * WordPress semantics.
 *
 * Everything here is data and passes over the graph -- no grammar, no parsing.
 * The PHP pack already stored literal call arguments on every reference, which
 * is what lets this run as a pure graph-to-graph transform.
 */
export default definePack({
  id: 'wordpress',
  name: 'WordPress',
  description: 'Hook graph, entity registry, and runtime semantics for WordPress.',

  vocabulary: {
    framework: 'wordpress',
    label: 'WordPress',
    entityKinds: ['post_type', 'taxonomy', 'rest_route', 'shortcode', 'block', 'cron_event'],
    hookExample: 'save_post',
    guidance:
      'WordPress actions and filters resolve to their handlers by priority, across plugin, theme and core boundaries.',
  },

  edgeKinds: [
    { id: 'wp:fires', label: 'fires', weight: 7, control: true, color: '#e11d48',
      description: 'Fires an action or filter.' },
    { id: 'wp:listens', label: 'listens', weight: 7, control: false, color: '#f59e0b',
      description: 'Registers a handler for an action or filter.' },
    { id: 'wp:dispatches', label: 'dispatches', weight: 8, control: true, color: '#d946ef',
      description: 'Hook to handler. This is the edge that makes the hook graph traversable.' },
    { id: 'wp:removes', label: 'removes', weight: 3, control: false, color: '#94a3b8',
      description: 'Unregisters a handler.' },
    { id: 'wp:registers', label: 'registers', weight: 6, control: false, color: '#0ea5e9',
      description: 'Registers a framework entity.' },
  ],

  symbolKinds: [
    { id: 'action', label: 'action', shape: 'hexagon', description: 'A WordPress action.' },
    { id: 'filter', label: 'filter', shape: 'hexagon', description: 'A WordPress filter.' },
  ],

  passes: [
    {
      id: 'wordpress:hooks',
      run: ((context: { db: GraphDb }) => {
        const { entities, edges, notes } = runHookPass(context.db);
        return { entities, edges, notes };
      }) as never,
    },
  ],
});

export { runHookPass, HOOK_CALLS, ENTITY_CALLS } from './hooks.ts';
