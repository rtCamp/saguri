import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createRequire } from 'node:module';
import { definePack } from '@saguri/registry';
import type { GraphDb } from '@saguri/core';
import { Facts } from '../../support/src/facts.ts';
import { scanSecrets } from '../../../packages/indexer/src/secrets.ts';
const require = createRequire(import.meta.url);
let yaml: typeof import('yaml') | undefined;
const parseYaml = (source: string) => (yaml ??= require('yaml') as typeof import('yaml')).parse(source);

type RecordData = Record<string, any>;
const record = (value: unknown): value is RecordData =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export interface ConfigDiagnostic {
  code: 'manifest_parse';
  path: string;
  message: string;
}

export function runConfigPass(db: GraphDb, root: string) {
  const facts = new Facts(db, 'config');
  const diagnostics: ConfigDiagnostic[] = [];
  const files = db.db
    .prepare("SELECT path FROM files WHERE lang IS NULL AND provenance<>'test' ORDER BY path")
    .all() as { path: string }[];
  for (const { path } of files) {
    const filename = basename(path);
    if (
      !['package.json', 'package-lock.json', 'composer.json', 'composer.lock'].includes(filename) &&
      !/(?:^|\/)\.github\/.*\.ya?ml$|(?:phpunit[^/]*\.xml|\.wp-env\.json)$/.test(path)
    )
      continue;
    try {
      const source = readFileSync(join(root, path), 'utf8');
      const data =
        filename === 'composer.lock' || path.endsWith('.json')
          ? JSON.parse(source)
          : /\.ya?ml$/.test(path)
            ? parseYaml(source)
            : { xml: source };
      if (!record(data)) throw new Error('Expected a manifest object');
      // A lockfile's body is thousands of resolved packages, each already a
      // dependency edge below; repeating it on the node only grows the index.
      const lockfile = filename === 'package-lock.json' || filename === 'composer.lock';
      const node = facts.entity(
        'manifest',
        path,
        null,
        lockfile
          ? {
              path,
              lockfile: true,
              packages:
                Object.keys(data.packages ?? data.dependencies ?? {}).length +
                (Array.isArray(data['packages-dev']) ? data['packages-dev'].length : 0),
            }
          : { path, data },
      );
      // A package node identifies a name/version. Declaration and resolution
      // are facts about a particular manifest, and belong on its dependency edge.
      const dependencies = new Map<string, { name: string; version: string | null; meta: RecordData }>();
      const add = (name: string, value: unknown, meta: RecordData, unversionedWorkspace = false) => {
        const version = unversionedWorkspace && value == null ? null : value;
        if (
          (version !== null && (typeof version !== 'string' || !version)) ||
          (version === null && !unversionedWorkspace)
        )
          throw new Error(`Missing string version for ${name}`);
        const key = version === null ? name : `${name}@${version}`;
        const previous = dependencies.get(key);
        if (previous) {
          if (meta.installation_path) {
            previous.meta.installation_paths.push(meta.installation_path);
            previous.meta.installations.push({
              path: meta.installation_path,
              dev: meta.dev === true,
              optional: meta.optional === true,
              link: meta.link === true,
              workspace: meta.workspace ?? null,
            });
          }
          if (meta.declared_range) previous.meta.declared_range = meta.declared_range;
          if (meta.link === true) previous.meta.link = true;
          if (meta.dependency_type && !previous.meta.dependency_types.includes(meta.dependency_type))
            previous.meta.dependency_types.push(meta.dependency_type);
          return;
        }
        const { installation_path, dependency_type, ...rest } = meta;
        dependencies.set(key, {
          name,
          version: version as string | null,
          meta: {
            ...rest,
            installation_paths: installation_path ? [installation_path] : [],
            installations: installation_path
              ? [
                  {
                    path: installation_path,
                    dev: meta.dev === true,
                    optional: meta.optional === true,
                    link: meta.link === true,
                    workspace: meta.workspace ?? null,
                  },
                ]
              : [],
            dependency_types: dependency_type ? [dependency_type] : [],
          },
        });
      };
      const declared = (groups: string[]) => {
        for (const group of groups) {
          if (data[group] === undefined) continue;
          if (!record(data[group])) throw new Error(`Expected ${group} to be an object`);
          for (const [name, version] of Object.entries(data[group]))
            add(name, version, {
              source: path,
              declared_range: version,
              resolved_version: null,
              dependency_type: group,
            });
        }
      };
      if (filename === 'package.json')
        declared(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']);
      else if (filename === 'composer.json') declared(['require', 'require-dev']);
      else if (filename === 'package-lock.json') {
        if (data.packages !== undefined) {
          if (!record(data.packages)) throw new Error('Expected npm packages to be an object');
          const rootPackage = data.packages[''] ?? {};
          if (!record(rootPackage)) throw new Error('Expected npm root package metadata to be an object');
          const ranges = {
            ...rootPackage.dependencies,
            ...rootPackage.devDependencies,
            ...rootPackage.optionalDependencies,
            ...rootPackage.peerDependencies,
          };
          for (const [installationPath, item] of Object.entries(data.packages)) {
            if (!installationPath) continue; // Project metadata is not a dependency.
            if (!record(item)) throw new Error(`Invalid npm package at ${installationPath}`);
            const marker = 'node_modules/';
            const start = installationPath.lastIndexOf(marker);
            // Non-node_modules keys describe workspaces; dependencies point at
            // them through link entries. Retain their actual package names.
            const linked =
              item.link === true && typeof item.resolved === 'string'
                ? data.packages[item.resolved]
                : undefined;
            if (item.link === true && !record(linked))
              throw new Error(`Unresolved workspace link at ${installationPath}`);
            const resolved = record(linked) ? linked : item;
            const name =
              typeof resolved.name === 'string'
                ? resolved.name
                : start >= 0
                  ? installationPath.slice(start + marker.length)
                  : null;
            if (!name) continue;
            const installedName = start >= 0 ? installationPath.slice(start + marker.length) : name;
            const topLevel = start === 0;
            add(
              name,
              resolved.version,
              {
                source: path,
                resolved_version: resolved.version ?? null,
                declared_range: topLevel ? (ranges[installedName] ?? null) : null,
                installation_path: installationPath,
                installation_name: installedName,
                dev: item.dev === true,
                optional: item.optional === true,
                link: item.link === true,
                workspace: item.link === true ? item.resolved : null,
              },
              item.link === true || start < 0,
            );
          }
        } else {
          const walk = (items: unknown, parent = '') => {
            if (items === undefined) return;
            if (!record(items)) throw new Error('Expected npm dependencies to be an object');
            for (const [name, item] of Object.entries(items)) {
              if (!record(item)) throw new Error(`Invalid npm dependency ${name}`);
              const installationPath = `${parent}${parent ? '/' : ''}node_modules/${name}`;
              add(name, item.version, {
                source: path,
                resolved_version: item.version,
                declared_range: null,
                installation_path: installationPath,
                dev: item.dev === true,
                optional: item.optional === true,
              });
              walk(item.dependencies, installationPath);
            }
          };
          walk(data.dependencies);
        }
      } else if (filename === 'composer.lock') {
        for (const group of ['packages', 'packages-dev']) {
          if (data[group] === undefined) continue;
          if (!Array.isArray(data[group])) throw new Error(`Expected Composer ${group} to be an array`);
          for (const item of data[group]) {
            if (!record(item) || typeof item.name !== 'string')
              throw new Error(`Invalid Composer package in ${group}`);
            add(item.name, item.version, {
              source: path,
              resolved_version: item.version,
              declared_range: null,
              dependency_type: group,
              dev: group === 'packages-dev',
            });
          }
        }
      }
      for (const [key, { name, version, meta }] of dependencies)
        facts.edge(node, facts.entity('package', key, null, { name, version }), 'depends_on', 1, meta);
      for (const [job, entry] of Object.entries(data.jobs ?? {}))
        for (const step of (entry as any).steps ?? [])
          if (step.uses)
            facts.edge(
              facts.entity('ci_job', `${path}:${job}`),
              facts.entity('package', step.uses),
              'depends_on',
            );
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
