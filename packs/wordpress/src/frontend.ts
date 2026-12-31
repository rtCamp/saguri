import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Facts, literal } from '../../support/src/facts.ts';
import { bindDirectives } from './directives.ts';

export function runFrontendFacts(facts: Facts, root: string): void {
  readStoreCalls(facts);
  bindDirectives(facts, root);
  readDirectiveMarkup(facts, root);
}

/** Data and Interactivity stores a script registers, reads or changes. */
function readStoreCalls(facts: Facts): void {
  const db = facts.db;
  const imports = db.db
    .prepare(
      "SELECT f.path,b.local_name,b.target_qname source_name,b.source_module FROM bindings b JOIN scopes sc ON sc.id=b.scope_id JOIN files f ON f.id=sc.file_id WHERE b.source_module IN ('@wordpress/data','@wordpress/interactivity') ORDER BY f.path,b.local_name",
    )
    .all() as { path: string; local_name: string; source_name: string; source_module: string }[];
  const imported = new Map(imports.map((item) => [`${item.path}:${item.local_name}`, item]));
  const names = [
    'registerStore',
    'createReduxStore',
    'select',
    'dispatch',
    'useSelect',
    'useDispatch',
    'store',
    ...imports.map((item) => item.local_name),
  ];
  for (const call of facts.calls([...new Set(names)])) {
    const binding = imported.get(`${call.path}:${call.name}`);
    const name = binding?.source_name ?? call.name;
    const interactive = binding?.source_module === '@wordpress/interactivity' && name === 'store';
    if (!interactive && call.receiver !== 'wp.data' && binding?.source_module !== '@wordpress/data') continue;
    const store = literal(call.args[0]);
    if (!store) {
      facts.notes.push(`${call.path}:${call.line}: dynamic store unresolved`);
      continue;
    }
    const registers = ['registerStore', 'createReduxStore', 'store'].includes(name);
    facts.edge(
      call.owner,
      facts.entity(interactive ? 'interactive_store' : 'data_store', store, registers ? call.owner : null),
      registers ? 'registers' : name.toLowerCase().includes('dispatch') ? 'writes' : 'reads',
      0.8,
      { path: call.path, line: call.line, partial: true },
    );
  }
}

/** Every `data-wp-*` attribute written in markup, and the store its element names. */
function readDirectiveMarkup(facts: Facts, root: string): void {
  for (const file of facts.files('*')) {
    if (!/\.(?:php|html|htm)$/.test(file.path)) continue;
    const source = readFileSync(join(root, file.path), 'utf8');
    if (!source.includes('data-wp-')) continue;
    for (const tag of source.matchAll(/<[A-Za-z][^>]*>/g)) {
      const attributes = [...tag[0].matchAll(/\b(data-wp-[\w:-]+)\s*=\s*(["'])(.*?)\2/g)];
      const namespace = attributes.find((item) => item[1] === 'data-wp-interactive')?.[3];
      const store = namespace ? facts.entity('interactive_store', namespace) : null;
      for (const attribute of attributes) {
        const line = source.slice(0, tag.index).split('\n').length;
        const directive = facts.entity(
          'interactive_directive',
          `${file.path}:${line}:${attribute[1]}:${attribute[3]}`,
          null,
          { path: file.path, line, attribute: attribute[1], expression: attribute[3], partial: true },
        );
        if (store) facts.edge(directive, store, 'depends_on', 0.8, { partial: true });
      }
    }
  }
}
