import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
const packageRoot = 'node_modules/@wp-hooks/wordpress-core';
const manifest = JSON.parse(readFileSync(`${packageRoot}/package.json`, 'utf8'));
if (manifest.version !== '1.13.0') throw new Error('unexpected hook catalog version');
const hooks = ['actions', 'filters']
  .flatMap((type) => JSON.parse(readFileSync(`${packageRoot}/hooks/${type}.json`, 'utf8')).hooks)
  .map((hook: any) => ({
    name: hook.name,
    kind: hook.type,
    args: hook.args,
    summary: hook.doc?.description ?? '',
    description: hook.doc?.long_description ?? '',
    tags: hook.doc?.tags ?? [],
  }))
  .sort((a: any, b: any) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
writeFileSync(
  'packs/wordpress/src/core-hooks.json',
  JSON.stringify({
    package: manifest.name,
    version: manifest.version,
    source_commit: '6bb3f47ccf1b58415ad8fbcd73ef404cae9cb187',
    license: manifest.license,
    hooks,
  }) + '\n',
);
copyFileSync(`${packageRoot}/LICENSE`, 'packs/wordpress/HOOK-CATALOG-LICENSE');
console.log(`generated ${hooks.length} core hooks from ${manifest.name}@${manifest.version}`);
