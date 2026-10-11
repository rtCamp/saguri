import { spawnSync } from 'node:child_process';
import { readdirSync, statSync, lstatSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Directories never worth walking, regardless of ignore files. */
const ALWAYS_SKIP = new Set([
  '.git', 'node_modules', 'vendor', 'dist', 'coverage',
  '.next', '.cache', '.venv', 'venv', '__pycache__', '.saguri',
  // '.codegraph' is the pre-rename index dir: still skipped so a stale one
  // on disk is never walked as source.
  '.codegraph',
]);

export interface DiscoverOptions {
  root: string;
  /** Lowercase, dot-prefixed. Files with other extensions are skipped. */
  extensions: readonly string[];
  /** Glob-ish patterns for non-source files packs asked to be recorded. */
  extraPatterns?: readonly string[];
  /** Cap for safety on pathological trees; reported, never silent. */
  limit?: number;
}

export interface Discovered {
  paths: string[];
  /** Matched an extraPattern but no language claims them. */
  auxiliary: string[];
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

  const extra = (options.extraPatterns ?? []).map(globToRegExp);
  const paths: string[] = [];
  const auxiliary: string[] = [];
  let truncated = false;

  for (const path of candidates) {
    if(path.split('/').includes('build')) {
      if(extra.some((re)=>re.test(path)))auxiliary.push(path);
      continue;
    }
    const dot = path.lastIndexOf('.');
    const claimed = dot >= 0 && extensions.has(path.slice(dot).toLowerCase());

    if (claimed) {
      if (paths.length >= limit) { truncated = true; break; }
      paths.push(path);
    } else if (extra.some((re) => re.test(path))) {
      auxiliary.push(path);
    }
  }

  paths.sort();
  auxiliary.sort();
  return { paths, auxiliary, truncated, usedGit: fromGit !== null };
}

/** `*` matches within a path segment, `**` across segments. */
function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = escaped
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*');
  return new RegExp(`^${body}$`);
}

function gitFiles(root: string): string[] | null {
  try {
    const proc = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (proc.status !== 0) return null;
    const out = new TextDecoder().decode(proc.stdout);
    return out
      .split('\0')
      .filter((p) => p.length > 0)
      .filter((p) => !p.split('/').some((segment) => ALWAYS_SKIP.has(segment)))
      // Git lists tracked symlinks; reading them hashes/parses target bytes,
      // which can never verify against the symlink blob at HEAD.
      .filter((p) => {
        try { return lstatSync(join(root, p)).isFile(); }
        catch { return false; }
      });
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
