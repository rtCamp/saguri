import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { globSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

// Start from an empty dist so files removed from the source never ship.
rmSync('dist', { recursive: true, force: true });
const catalog = spawnSync(process.execPath, ['scripts/gen-hook-catalog.ts'], { stdio: 'inherit' });
if (catalog.status !== 0) process.exit(catalog.status ?? 1);
const result = spawnSync('node_modules/.bin/tsc', ['-p', 'tsconfig.build.json'], { stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status ?? 1);
const workspaceExports = new Map<string, string>();
for (const directory of ['packages', 'packs']) {
  for (const path of globSync(`${directory}/*/package.json`)) {
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    for (const key of Object.keys(manifest.exports ?? {}))
      manifest.exports[key] = manifest.exports[key].replace(/\.ts$/, '.js');
    const target = `dist/${path}`;
    for (const [key, value] of Object.entries(manifest.exports ?? {})) {
      const specifier = key === '.' ? manifest.name : `${manifest.name}/${key.slice(2)}`;
      workspaceExports.set(specifier, join(dirname(target), value as string));
    }
    mkdirSync(target.slice(0, target.lastIndexOf('/')), { recursive: true });
    writeFileSync(target, JSON.stringify(manifest, null, 2) + '\n');
  }
}
// Keep the workspace directory layout while making the published package independent
// of npm's development-only workspace symlinks.
for (const path of globSync(['dist/packages/**/*.js', 'dist/packs/**/*.js'])) {
  const source = readFileSync(path, 'utf8');
  const rewritten = source.replace(
    /\b(from\s*|import\s*\(\s*)(['"])(@saguri\/[^'"]+)\2/g,
    (_match, prefix, quote, specifier) => {
      const target = workspaceExports.get(specifier);
      if (!target) throw new Error(`Unknown workspace import: ${specifier} in ${path}`);
      const local = relative(dirname(path), target).replaceAll('\\', '/');
      return `${prefix}${quote}${local.startsWith('.') ? local : `./${local}`}${quote}`;
    },
  );
  if (source !== rewritten) writeFileSync(path, rewritten);
}
for (const path of globSync('packs/*/src/*.json')) {
  mkdirSync(`dist/${path.slice(0, path.lastIndexOf('/'))}`, { recursive: true });
  cpSync(path, `dist/${path}`);
}
// The README, the license and the generated WordPress catalogs' upstream notices ship with the build.
for (const path of ['LICENSE', 'README.md', ...globSync('packs/*/*-LICENSE')]) cpSync(path, `dist/${path}`);
for (const directory of ['grammars', 'skills']) cpSync(directory, `dist/${directory}`, { recursive: true });
cpSync('package-lock.json', 'dist/package-lock.json');
// npm excludes package-lock.json from published tarballs; retain its runtime identity.
cpSync('package-lock.json', 'dist/dependency-lock.json');
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
manifest.private = false;
manifest.files = ['packages', 'packs', 'grammars', 'skills', 'dependency-lock.json', 'build-info.json'];
manifest.bin = { sgr: './packages/cli/src/bin.js' };
manifest.scripts = { sgr: 'node packages/cli/src/bin.js' };
writeFileSync('dist/package.json', JSON.stringify(manifest, null, 2) + '\n');
const ref = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' });
writeFileSync(
  'dist/build-info.json',
  JSON.stringify({ ref: ref.status === 0 ? ref.stdout.trim() : null }) + '\n',
);
