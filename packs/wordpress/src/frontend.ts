import { readFileSync } from 'node:fs';
import { join, dirname, posix } from 'node:path';
import { Facts, literal } from '../../support/src/facts.ts';

export function runFrontendFacts(facts: Facts, root: string): void {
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
  bindDirectives(facts, root);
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

/**
 * PHP that emits Interactivity API directives, linked to the store they bind.
 *
 * Markup carries the binding: `data-wp-interactive="ns"` (or the JSON form
 * `{ "namespace": "ns" }`) names the store, and `data-wp-on--click="actions.play"`
 * names one of its members. In PHP it is written as HTML in a template or as
 * strings handed to `WP_HTML_Tag_Processor::set_attribute()`. Each function,
 * method or template file that writes a directive gets a `binds` edge to its
 * store: the namespace it writes, else the one its file writes, else the one
 * store whose script defines the member the directive names. This is what
 * answers "which PHP wires this store", which no call edge can.
 */
function bindDirectives(facts: Facts, root: string): void {
  const raw = facts.db.db;
  // Store -> member names: the functions and methods its registering file declares.
  const stores = raw
    .prepare(
      `SELECT DISTINCT n.name store, f.id file_id FROM edges e JOIN entities n ON n.id = e.dst AND n.kind = 'interactive_store'
      JOIN symbols s ON s.id = e.src JOIN files f ON f.id = s.file_id WHERE e.type = 'wordpress:registers'`,
    )
    .all() as { store: string; file_id: number }[];
  const memberRows = raw.prepare(
    "SELECT name FROM symbols WHERE file_id = ? AND kind IN ('function','method','property','variable')",
  );
  const members = new Map<string, Set<string>>();
  for (const { store, file_id } of stores) {
    const set = members.get(store) ?? new Set<string>();
    for (const row of memberRows.all(file_id) as { name: string }[]) set.add(row.name);
    members.set(store, set);
  }
  const enclosing =
    raw.prepare(`SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.kind IN ('function','method') AND s.line_start <= ? AND s.line_end >= ?
      ORDER BY s.line_end - s.line_start LIMIT 1`);
  const fileSymbol = raw.prepare(
    "SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.kind = 'file' LIMIT 1",
  );
  for (const file of facts.files('*.php')) {
    let source: string;
    try {
      source = readFileSync(join(root, file.path), 'utf8');
    } catch {
      continue;
    }
    if (!source.includes('data-wp-')) continue;
    const bySymbol = new Map<
      string,
      { namespaces: Set<string>; directives: { attribute: string; expression: string; line: number }[] }
    >();
    const fileNamespaces = new Set<string>();
    for (const match of source.matchAll(/(data-wp-[\w:-]+)['"]?\s*(?:,|=>|=)\s*(['"])(.*?)\2/g)) {
      const attribute = match[1]!,
        expression = match[3]!;
      const line = source.slice(0, match.index).split('\n').length;
      const owner =
        (enclosing.get(file.path, line, line) as { id: string } | undefined)?.id ??
        (fileSymbol.get(file.path) as { id: string } | undefined)?.id;
      if (!owner) continue;
      const entry = bySymbol.get(owner) ?? { namespaces: new Set<string>(), directives: [] };
      if (attribute === 'data-wp-interactive') {
        let namespace = expression.trim();
        if (namespace.startsWith('{')) {
          try {
            namespace = String(JSON.parse(namespace).namespace ?? '');
          } catch {
            namespace = /"namespace"\s*:\s*"([^"]+)"/.exec(namespace)?.[1] ?? '';
          }
        }
        if (namespace) {
          entry.namespaces.add(namespace);
          fileNamespaces.add(namespace);
        }
      } else entry.directives.push({ attribute, expression, line });
      bySymbol.set(owner, entry);
    }
    for (const [owner, { namespaces, directives }] of bySymbol) {
      let targets = [...namespaces];
      let confidence = 0.9;
      if (!targets.length && fileNamespaces.size === 1) {
        targets = [...fileNamespaces];
        confidence = 0.8;
      }
      if (!targets.length) {
        const named = directives
          .map((d) => /^!?(?:actions|callbacks|state)\.(\w+)/.exec(d.expression)?.[1])
          .filter((name): name is string => !!name);
        const matching = [...members]
          .filter(([, set]) => named.length > 0 && named.every((name) => set.has(name)))
          .map(([store]) => store);
        if (matching.length === 1) {
          targets = matching;
          confidence = 0.7;
        }
      }
      for (const store of targets)
        facts.edge(owner, facts.entity('interactive_store', store), 'binds', confidence, {
          directives: directives.slice(0, 10),
          path: file.path,
        });
    }
  }
}

export function runAssetAliases(facts: Facts, root: string): void {
  const db = facts.db;
  const files = new Set(facts.files('*').map((file) => file.path));
  const sourceFor = (output: string): string | null => {
    const source = output.replace(/(^|\/)build\//, '$1src/');
    if (source === output) return null;
    const stem = source.replace(/\.(?:js|css|php)$/, '');
    return (
      [source, `${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.scss`, `${stem}.css`, `${stem}.php`].find(
        (path) => files.has(path),
      ) ?? null
    );
  };
  const alias = (output: string, source: string, meta: unknown) =>
    db.db.run(
      'INSERT INTO aliases VALUES(?,?,?,?) ON CONFLICT(alias,kind) DO UPDATE SET target=excluded.target,meta=excluded.meta',
      [output, source, 'wordpress:build', JSON.stringify(meta)],
    );
  for (const file of facts.files('*.asset.php')) {
    const output = file.path.replace(/\.asset\.php$/, '.js');
    const source = sourceFor(output);
    if (!source) {
      facts.notes.push(`${file.path}: source alias unresolved`);
      continue;
    }
    const text = readFileSync(join(root, file.path), 'utf8');
    const dependencies = text.match(/['"]dependencies['"]\s*=>\s*(?:array\s*\(|\[)([\s\S]*?)(?:\)|\])/i)?.[1];
    const handles = [...(dependencies ?? '').matchAll(/['"](wp-[\w-]+)['"]/g)].map((match) => match[1]!);
    alias(output, source, { asset: file.path, dependencies: handles, convention: 'wp-scripts' });
    alias(file.path, source, { output });
  }
  for (const file of facts.files('*block.json')) {
    let data: any;
    try {
      data = JSON.parse(readFileSync(join(root, file.path), 'utf8'));
    } catch {
      continue;
    }
    const block = facts.entity('block', String(data.name ?? file.path), null, { ...data, path: file.path });
    for (const key of [
      'render',
      'editorScript',
      'script',
      'viewScript',
      'viewScriptModule',
      'style',
      'viewStyle',
    ])
      for (const value of [data[key]].flat()) {
        if (typeof value !== 'string' || !value.startsWith('file:')) continue;
        const output = posix.normalize(posix.join(dirname(file.path), value.slice(5)));
        const source = sourceFor(output) ?? (files.has(output) ? output : null);
        if (!source) {
          facts.notes.push(`${file.path}: ${value} source unresolved`);
          continue;
        }
        alias(output, source, { block: data.name, field: key });
        const template =
          key === 'render'
            ? (db.db
                .prepare(
                  "SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.path=? AND s.kind='file'",
                )
                .get(source) as { id: string } | undefined)
            : undefined;
        if (template) {
          facts.edge(block, template.id, 'dispatches', 1, { role: 'render' });
          facts.entry(template.id, 'block_render');
        }
        db.db.run('UPDATE entities SET meta=json_set(meta,?,?) WHERE id=?', [
          `$.source_${key}`,
          source,
          block,
        ]);
      }
  }
}
