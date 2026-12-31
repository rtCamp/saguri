export type RecordData = Record<string, any>;
export const record = (value: unknown): value is RecordData =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

interface Dependency {
  name: string;
  version: string | null;
  meta: RecordData;
}

const installation = (meta: RecordData) => ({
  path: meta.installation_path,
  dev: meta.dev === true,
  optional: meta.optional === true,
  link: meta.link === true,
  workspace: meta.workspace ?? null,
});

/**
 * The packages one manifest names, one entry per name and version.
 *
 * A package node identifies a name/version. Declaration and resolution are facts
 * about a particular manifest, and belong on its dependency edge.
 */
class Dependencies extends Map<string, Dependency> {
  add(name: string, value: unknown, meta: RecordData, unversionedWorkspace = false): void {
    const version = unversionedWorkspace && value == null ? null : value;
    if (version !== null ? typeof version !== 'string' || !version : !unversionedWorkspace)
      throw new Error(`Missing string version for ${name}`);
    const key = version === null ? name : `${name}@${version}`;
    const previous = this.get(key);
    if (previous) {
      this.merge(previous.meta, meta);
      return;
    }
    const { installation_path, dependency_type, ...rest } = meta;
    this.set(key, {
      name,
      version: version as string | null,
      meta: {
        ...rest,
        installation_paths: installation_path ? [installation_path] : [],
        installations: installation_path ? [installation(meta)] : [],
        dependency_types: dependency_type ? [dependency_type] : [],
      },
    });
  }

  private merge(previous: RecordData, meta: RecordData): void {
    if (meta.installation_path) {
      previous.installation_paths.push(meta.installation_path);
      previous.installations.push(installation(meta));
    }
    if (meta.declared_range) previous.declared_range = meta.declared_range;
    if (meta.link === true) previous.link = true;
    if (meta.dependency_type && !previous.dependency_types.includes(meta.dependency_type))
      previous.dependency_types.push(meta.dependency_type);
  }
}

/** The ranges a manifest asks for: package.json, composer.json. */
function readDeclared(found: Dependencies, path: string, data: RecordData, groups: string[]): void {
  for (const group of groups) {
    if (data[group] === undefined) continue;
    if (!record(data[group])) throw new Error(`Expected ${group} to be an object`);
    for (const [name, version] of Object.entries(data[group]))
      found.add(name, version, {
        source: path,
        declared_range: version,
        resolved_version: null,
        dependency_type: group,
      });
  }
}

/** package-lock.json from npm 7 on: a flat list keyed by where each package is installed. */
function readNpmPackages(found: Dependencies, path: string, packages: unknown): void {
  if (!record(packages)) throw new Error('Expected npm packages to be an object');
  const rootPackage = packages[''] ?? {};
  if (!record(rootPackage)) throw new Error('Expected npm root package metadata to be an object');
  const ranges = {
    ...rootPackage.dependencies,
    ...rootPackage.devDependencies,
    ...rootPackage.optionalDependencies,
    ...rootPackage.peerDependencies,
  };
  const marker = 'node_modules/';
  for (const [installationPath, item] of Object.entries(packages)) {
    if (!installationPath) continue; // Project metadata is not a dependency.
    if (!record(item)) throw new Error(`Invalid npm package at ${installationPath}`);
    const start = installationPath.lastIndexOf(marker);
    // Non-node_modules keys describe workspaces; dependencies point at
    // them through link entries. Retain their actual package names.
    const linked =
      item.link === true && typeof item.resolved === 'string' ? packages[item.resolved] : undefined;
    if (item.link === true && !record(linked))
      throw new Error(`Unresolved workspace link at ${installationPath}`);
    const resolved = record(linked) ? linked : item;
    const installed = start >= 0 ? installationPath.slice(start + marker.length) : null;
    const name = typeof resolved.name === 'string' ? resolved.name : installed;
    if (!name) continue;
    const installedName = installed ?? name;
    found.add(
      name,
      resolved.version,
      {
        source: path,
        resolved_version: resolved.version ?? null,
        declared_range: start === 0 ? (ranges[installedName] ?? null) : null,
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
}

/** package-lock.json before npm 7: dependencies nested inside each other. */
function readNestedNpm(found: Dependencies, path: string, items: unknown, parent = ''): void {
  if (items === undefined) return;
  if (!record(items)) throw new Error('Expected npm dependencies to be an object');
  for (const [name, item] of Object.entries(items)) {
    if (!record(item)) throw new Error(`Invalid npm dependency ${name}`);
    const installationPath = `${parent}${parent ? '/' : ''}node_modules/${name}`;
    found.add(name, item.version, {
      source: path,
      resolved_version: item.version,
      declared_range: null,
      installation_path: installationPath,
      dev: item.dev === true,
      optional: item.optional === true,
    });
    readNestedNpm(found, path, item.dependencies, installationPath);
  }
}

function readComposerLock(found: Dependencies, path: string, data: RecordData): void {
  for (const group of ['packages', 'packages-dev']) {
    if (data[group] === undefined) continue;
    if (!Array.isArray(data[group])) throw new Error(`Expected Composer ${group} to be an array`);
    for (const item of data[group]) {
      if (!record(item) || typeof item.name !== 'string')
        throw new Error(`Invalid Composer package in ${group}`);
      found.add(item.name, item.version, {
        source: path,
        resolved_version: item.version,
        declared_range: null,
        dependency_type: group,
        dev: group === 'packages-dev',
      });
    }
  }
}

/** Every package a manifest or lockfile names. Throws when the file is not what its name says. */
export function readDependencies(
  path: string,
  filename: string,
  data: RecordData,
): ReadonlyMap<string, Dependency> {
  const found = new Dependencies();
  if (filename === 'package.json')
    readDeclared(found, path, data, [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ]);
  else if (filename === 'composer.json') readDeclared(found, path, data, ['require', 'require-dev']);
  else if (filename === 'composer.lock') readComposerLock(found, path, data);
  else if (filename === 'package-lock.json') {
    if (data.packages !== undefined) readNpmPackages(found, path, data.packages);
    else readNestedNpm(found, path, data.dependencies);
  }
  return found;
}
