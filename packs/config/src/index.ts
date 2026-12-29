import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import { definePack } from '@saguri/registry';
import { type GraphDb, scanSecrets } from '@saguri/core';
import { Facts } from '../../support/src/facts.ts';
import { readDependencies, record, type RecordData } from './dependencies.ts';

const require = createRequire(import.meta.url);
let yaml: typeof import('yaml') | undefined;
const parseYaml = (source: string) => (yaml ??= require('yaml') as typeof import('yaml')).parse(source);

export interface ConfigDiagnostic {
  code: 'manifest_parse';
  path: string;
  message: string;
}

function readManifest(root: string, path: string): RecordData {
  const source = readFileSync(join(root, path), 'utf8');
  const data =
    path.endsWith('.json') || basename(path) === 'composer.lock'
      ? JSON.parse(source)
      : /\.ya?ml$/.test(path)
        ? parseYaml(source)
        : { xml: source };
  if (!record(data)) throw new Error('Expected a manifest object');
  return data;
}

/**
 * A lockfile's body is thousands of resolved packages, each already a
 * dependency edge; repeating it on the node only grows the index.
 */
function manifestMeta(path: string, filename: string, data: RecordData): RecordData {
  if (filename !== 'package-lock.json' && filename !== 'composer.lock') return { path, data };
  return {
    path,
    lockfile: true,
    packages:
      Object.keys(data.packages ?? data.dependencies ?? {}).length +
      (Array.isArray(data['packages-dev']) ? data['packages-dev'].length : 0),
  };
}

function writeManifest(facts: Facts, path: string, data: RecordData): void {
  const filename = basename(path);
  const node = facts.entity('manifest', path, null, manifestMeta(path, filename, data));
  for (const [key, { name, version, meta }] of readDependencies(path, filename, data))
    facts.edge(node, facts.entity('package', key, null, { name, version }), 'depends_on', 1, meta);
  for (const [job, entry] of Object.entries(data.jobs ?? {}))
    for (const step of (entry as any).steps ?? [])
      if (step.uses)
        facts.edge(
          facts.entity('ci_job', `${path}:${job}`),
          facts.entity('package', step.uses),
          'depends_on',
        );
}

export function runConfigPass(db: GraphDb, root: string) {
  const facts = new Facts(db, 'config');
  const diagnostics: ConfigDiagnostic[] = [];
  const files = db.db
    .prepare("SELECT path FROM files WHERE lang IS NULL AND provenance<>'test' ORDER BY path")
    .all() as { path: string }[];
  for (const { path } of files) {
    if (
      !['package.json', 'package-lock.json', 'composer.json', 'composer.lock'].includes(basename(path)) &&
      !/(?:^|\/)\.github\/.*\.ya?ml$|(?:phpunit[^/]*\.xml|\.wp-env\.json)$/.test(path)
    )
      continue;
    try {
      writeManifest(facts, path, readManifest(root, path));
    } catch (error) {
      const message = scanSecrets((error as Error).message).source;
      diagnostics.push({ code: 'manifest_parse', path, message });
      facts.notes.push(`[config:manifest_parse] ${path}: ${message}`);
    }
  }
  return { entities: facts.entities, edges: facts.edges, notes: facts.notes, diagnostics };
}

export default definePack({
  id: 'config',
  name: 'Config',
  description: 'Manifests, dependencies and CI configuration.',
  fileReaders: [
    {
      id: 'config:files',
      match: [
        '**/package.json',
        '**/package-lock.json',
        '**/composer.json',
        '**/composer.lock',
        '**/.github/workflows/*.yml',
        '**/.github/workflows/*.yaml',
        '**/.github/dependabot.yml',
        '**/phpunit*.xml',
        '**/.wp-env.json',
      ],
    },
  ],
  passes: [
    {
      id: 'config:facts',
      inputs: [
        '**/package.json',
        '**/package-lock.json',
        '**/composer.json',
        '**/composer.lock',
        '**/.github/**/*.yml',
        '**/.github/**/*.yaml',
        '**/phpunit*.xml',
        '**/.wp-env.json',
      ],
      run: ((context: { db: GraphDb; root: string }) => runConfigPass(context.db, context.root)) as never,
    },
  ],
  vocabulary: { framework: 'config', label: 'Config', entityKinds: ['package', 'manifest', 'ci_job'] },
  edgeKinds: [
    {
      id: 'config:depends_on',
      label: 'depends on',
      weight: 5,
      control: false,
      color: '#64748b',
      description: 'Declared or resolved package dependency.',
    },
  ],
});
