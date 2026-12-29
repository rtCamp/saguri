import { runFrappeFacts } from './facts.ts';
import { definePack } from '@saguri/registry';
import type { GraphDb } from '@saguri/core';

import { runFrappePass } from './hooks.ts';

export default definePack({
  id: 'frappe',
  name: 'Frappe',
  description: 'DocTypes, document lifecycle events, scheduled jobs and whitelisted endpoints.',

  vocabulary: {
    framework: 'frappe',
    label: 'Frappe',
    entityKinds: ['doctype', 'doc_event', 'scheduled_job', 'whitelisted_method'],
    hookExample: 'Sales Invoice:on_submit',
    guidance:
      'Frappe doc_events and scheduler_events resolve from hooks.py to their handler functions, and DocTypes link to their controller classes.',
  },

  // hooks.py is Python and already indexed as source; the DocType schemas are
  // JSON that no language claims, so the pack asks for them explicitly.
  fileReaders: [
    {
      id: 'frappe:config',
      match: ['**/hooks.py', '**/doctype/*/*.json', '**/patches.txt', '**/site_config.json'],
    },
  ],

  edgeKinds: [
    ...['calls_method', 'doc_event', 'extends'].map((id) => ({
      id: `frappe:${id}`,
      label: id,
      weight: 8,
      control: true,
      color: '#7c3aed',
      description: id,
      ...(id === 'calls_method'
        ? { role: 'calls' as const }
        : id === 'doc_event'
          ? { role: 'fires' as const }
          : {}),
    })),
    ...['reads', 'writes'].map((id) => ({
      id: `frappe:${id}`,
      label: id,
      weight: 3,
      control: false,
      color: '#059669',
      description: id,
    })),
    {
      id: 'frappe:fires',
      label: 'fires',
      weight: 7,
      control: true,
      color: '#0891b2',
      description: 'A DocType fires one of its lifecycle events.',
    },
    {
      id: 'frappe:dispatches',
      label: 'dispatches',
      weight: 8,
      control: true,
      color: '#7c3aed',
      description: 'Event or scheduled job to its handler function.',
    },
    {
      id: 'frappe:implements_doctype',
      label: 'controller',
      weight: 9,
      control: false,
      color: '#059669',
      description: 'A controller class implementing a DocType.',
    },
    {
      id: 'frappe:links',
      label: 'link field',
      weight: 5,
      control: false,
      color: '#65a30d',
      description: 'A Link field pointing at another DocType.',
    },
    {
      id: 'frappe:overrides',
      label: 'overrides',
      weight: 6,
      control: false,
      color: '#dc2626',
      description: 'A hooks.py override of a method or controller class.',
    },
  ],

  passes: [
    {
      id: 'frappe:hooks',
      run: (async (context: { db: GraphDb; root: string }) => {
        const { entities, edges, notes } = await runFrappePass(context.db, context.root);
        return { entities, edges, notes };
      }) as never,
    },
    {
      id: 'frappe:facts',
      run: ((context: { db: GraphDb; root: string }) => runFrappeFacts(context.db, context.root)) as never,
    },
  ],
});

export { parseModuleAssignments } from './hooks-file.ts';
export { runFrappePass, LIFECYCLE_EVENTS } from './hooks.ts';
