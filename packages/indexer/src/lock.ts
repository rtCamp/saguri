import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export const LOCK_EXIT_CODE = 73;
export class IndexLocked extends Error { readonly exitCode = LOCK_EXIT_CODE; }
export function acquireIndexLock(root: string): () => void {
  const directory = join(root, '.saguri');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'index.lock');
  let fd: number;
  try { fd = openSync(path, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new IndexLocked(`index already running for ${root}; lock: ${path}`);
    throw error;
  }
  writeFileSync(fd, JSON.stringify({ pid: process.pid }));
  closeSync(fd);
  return () => unlinkSync(path);
}
