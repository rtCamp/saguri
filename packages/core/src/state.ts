import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';

/** Create `<root>/.saguri/` with a `.gitignore` that hides the whole directory from git, itself included. */
export function stateDirectory(root: string): string {
  const directory = join(root, '.saguri');
  mkdirSync(directory, { recursive: true });
  try {
    writeFileSync(join(directory, '.gitignore'), '*\n', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return directory;
}

/** Cut the project root and home directory out of error text before it is stored. */
export function withoutLocalPaths<T>(value: T, root: string): T {
  return JSON.parse(
    JSON.stringify(value, (_key, item) =>
      typeof item === 'string' ? item.replaceAll(root + sep, '').replaceAll(homedir() + sep, '~/') : item,
    ),
  );
}
