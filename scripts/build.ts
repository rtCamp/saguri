import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { globSync } from 'node:fs';

const catalog = spawnSync(process.execPath, ['scripts/gen-hook-catalog.ts'], {stdio:'inherit'});
if (catalog.status !== 0) process.exit(catalog.status ?? 1);
const result = spawnSync('node_modules/.bin/tsc', ['-p', 'tsconfig.build.json'], { stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status ?? 1);
for (const directory of ['packages', 'packs']) {
  for (const path of globSync(`${directory}/*/package.json`)) {
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    for (const key of Object.keys(manifest.exports ?? {})) manifest.exports[key] = manifest.exports[key].replace(/\.ts$/, '.js');
    const target = `dist/${path}`;
    mkdirSync(target.slice(0, target.lastIndexOf('/')), { recursive: true });
    writeFileSync(target, JSON.stringify(manifest, null, 2) + '\n');
  }
}
for (const path of globSync('packs/*/src/*.json')) { mkdirSync(`dist/${path.slice(0,path.lastIndexOf('/'))}`,{recursive:true}); cpSync(path,`dist/${path}`); }
for (const directory of ['grammars', 'skills']) cpSync(directory, `dist/${directory}`, { recursive: true });
cpSync('package-lock.json','dist/package-lock.json');
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
manifest.bin = { sgr: './packages/cli/src/bin.js' };
manifest.scripts = { sgr: 'node packages/cli/src/bin.js' };
writeFileSync('dist/package.json', JSON.stringify(manifest, null, 2) + '\n');
const ref = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' });
writeFileSync('dist/build-info.json', JSON.stringify({ ref: ref.status === 0 ? ref.stdout.trim() : null }) + '\n');
