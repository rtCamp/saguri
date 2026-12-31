// Usage: node scripts/gen-platform-catalog.ts <php-stubs/wordpress-stubs checkout at TAG>
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TAG = 'v7.1.2';
const COMMIT = '6926c5156431a3ff909d43faa16a92a0bc0c2428';
const checkout = process.argv[2];
if (!checkout)
  throw new Error(
    `usage: node scripts/gen-platform-catalog.ts <php-stubs/wordpress-stubs checkout at ${TAG}>`,
  );
const manifest = JSON.parse(readFileSync(join(checkout, 'composer.json'), 'utf8'));
if (manifest.name !== 'php-stubs/wordpress-stubs' || manifest.license !== 'MIT')
  throw new Error('unexpected stubs package');
const source = readFileSync(join(checkout, 'wordpress-stubs.php'), 'utf8');

// Only the global namespace: a bare call in plugin code falls back to it, and
// the namespaced blocks are libraries WordPress bundles under their own names.
const functions = new Set<string>();
const classes: Record<string, string> = {};
let global = false;
for (const line of source.split('\n')) {
  const namespace = /^namespace\s*([^{\s]*)\s*\{/.exec(line);
  if (namespace) {
    global = namespace[1] === '';
    continue;
  }
  if (!global) continue;
  const fn = /^ {4}function\s+&?\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(line);
  if (fn) {
    functions.add(fn[1]!);
    continue;
  }
  const type =
    /^ {4}(?:(?:final|abstract|readonly)\s+)*(class|interface|trait|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
      line,
    );
  if (type) classes[type[2]!] = type[1] === 'enum' ? 'class' : type[1]!;
}
if (functions.size < 3000 || Object.keys(classes).length < 300)
  throw new Error(
    `stubs look truncated: ${functions.size} functions, ${Object.keys(classes).length} classes`,
  );

const sortedClasses = Object.fromEntries(
  Object.entries(classes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
);
writeFileSync(
  'packs/wordpress/src/core-declarations.json',
  JSON.stringify({
    package: manifest.name,
    version: TAG,
    source_commit: COMMIT,
    license: manifest.license,
    upstream: 'WordPress core (GPL-2.0-or-later); names only, no stub bodies or docs',
    functions: [...functions].sort(),
    classes: sortedClasses,
  }) + '\n',
);
copyFileSync(join(checkout, 'LICENSE'), 'packs/wordpress/PLATFORM-CATALOG-LICENSE');
console.log(
  `generated ${functions.size} functions and ${Object.keys(classes).length} classes from ${manifest.name}@${TAG}`,
);
