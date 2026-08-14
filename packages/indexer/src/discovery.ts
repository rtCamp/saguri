import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Directories never worth walking, regardless of ignore files. */
const ALWAYS_SKIP = new Set([
  '.git', 'node_modules', 'vendor', 'dist', 'build', 'coverage',
  '.next', '.cache', '.venv', 'venv', '__pycache__', '.codegraph',
]);

export interface DiscoverOptions {
  root: string;
  /** Lowercase, dot-prefixed. Files with other extensions are skipped. */
  extensions: readonly string[];
  /** Cap for safety on pathological trees; reported, never silent. */
  limit?: number;
}

export interface Discovered {
  paths: string[];
  truncated: boolean;
  usedGit: boolean;
}

/**
 * Find indexable files.
 *
 * Prefers `git ls-files`, which gives .gitignore handling for free and matches
 * what a developer considers "their code". Falls back to a filtered walk
 * outside a git repository.
 */
export function discover(options: DiscoverOptions): Discovered {
  const extensions = new Set(options.extensions.map((e) => e.toLowerCase()));
  const limit = options.limit ?? 2_000_000;

  const fromGit = gitFiles(options.root);
  const candidates = fromGit ?? walk(options.root, options.root);

  const paths: string[] = [];
  let truncated = false;
  for (const path of candidates) {
    const dot = path.lastIndexOf('.');
    if (dot < 0 || !extensions.has(path.slice(dot).toLowerCase())) continue;
    if (paths.length >= limit) {
      truncated = true;
      break;
    }
    paths.push(path);
  }

  paths.sort();
  return { paths, truncated, usedGit: fromGit !== null };
}

function gitFiles(root: string): string[] | null {
  try {
    const proc = Bun.spawnSync(['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (proc.exitCode !== 0) return null;
    const out = new TextDecoder().decode(proc.stdout);
    return out
      .split('\0')
      .filter((p) => p.length > 0)
      .filter((p) => !p.split('/').some((segment) => ALWAYS_SKIP.has(segment)));
  } catch {
    return null;
  }
}

function walk(dir: string, root: string, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.') {
      if (ALWAYS_SKIP.has(entry.name)) continue;
    }
    if (ALWAYS_SKIP.has(entry.name)) continue;

    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, root, out);
    } else if (entry.isFile()) {
      out.push(relative(root, full).split(sep).join('/'));
    }
  }
  return out;
}

export interface FileStat {
  path: string;
  size: number;
  mtime: number;
}

export function statFile(root: string, path: string): FileStat | null {
  try {
    const s = statSync(join(root, path));
    return { path, size: s.size, mtime: Math.floor(s.mtimeMs) };
  } catch {
    return null;
  }
}
