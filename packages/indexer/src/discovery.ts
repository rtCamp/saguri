import { spawnSync } from 'node:child_process';
import { readdirSync, statSync, lstatSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Directories never worth walking, regardless of ignore files. */
const ALWAYS_SKIP = new Set([
  '.git',
  'node_modules',
  'vendor',
  'dist',
  'coverage',
  '.next',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  '.saguri',
  // '.codegraph' is the pre-rename index dir: still skipped so a stale one
  // on disk is never walked as source.
  '.codegraph',
]);

/** Never indexed, even when a rule names them: saguri's own state and Git's. */
const NEVER_INDEX = new Set(['.git', '.saguri', '.codegraph']);

/** A path segment discovery skips unless a rule names it. */
const isSkippedSegment = (segment: string) => ALWAYS_SKIP.has(segment) || segment === 'build';

export interface DiscoverOptions {
  root: string;
  /** Lowercase, dot-prefixed. Files with other extensions are skipped. */
  extensions: readonly string[];
  /** Glob-ish patterns for non-source files packs asked to be recorded. */
  extraPatterns?: readonly string[];
  /** Cap for safety on pathological trees; reported, never silent. */
  limit?: number;
  /**
   * Globs from rules that explicitly ask for indexing. A skipped directory
   * (`vendor`, `node_modules`, `build`, ...) is walked only when one of these
   * matches it with a segment that spells part of its name (`vendor`, `vend*`),
   * so `vendor/rtcamp/**` opts that package in while `**` alone changes nothing. The walk ignores .gitignore,
   * which is where installers usually list these directories.
   */
  include?: readonly string[];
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
  const discovered = fromGit ?? walk(options.root, options.root);
  const optIn = optInFiles(options.root, options.include ?? []);
  const candidates = optIn.length === 0 ? discovered : [...new Set([...discovered, ...optIn])];
  const optedIn = new Set(optIn);

  const extra = (options.extraPatterns ?? []).map(globToRegExp);
  const paths: string[] = [];
  const auxiliary: string[] = [];
  let truncated = false;

  for (const path of candidates) {
    if (!optedIn.has(path) && path.split('/').includes('build')) {
      if (extra.some((re) => re.test(path))) auxiliary.push(path);
      continue;
    }
    const dot = path.lastIndexOf('.');
    const claimed = dot >= 0 && extensions.has(path.slice(dot).toLowerCase());

    if (claimed) {
      if (paths.length >= limit) {
        truncated = true;
        break;
      }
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
  // `?` is a literal, never a regex quantifier.
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const body = escaped
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*');
  return new RegExp(`^${body}$`);
}

/**
 * Files under skipped directories that an opt-in rule names explicitly.
 *
 * Each pattern is matched from the repository root, so branches that cannot
 * match are never read and symlinks are never followed. A skipped directory is
 * entered only when a literal character of the rule matches inside its name
 * (`vendor`, `vend*`, `vend**`), never through a bare `*` or `**`:
 * `vendor/acme/**` opts that package in without also pulling in
 * `vendor/acme/node_modules`. Only files under at least one skipped directory
 * are returned; normal discovery, .gitignore included, decides everything else.
 * A file is accepted only by the full-path glob, the one provenance uses.
 */
function optInFiles(root: string, patterns: readonly string[]): string[] {
  // Necessary condition, so most rules (`**`, `src/**`) cost no walk: a run
  // of literal characters holds no `/`, so one matched inside a skipped
  // name lies wholly within it.
  const rules: OptInRule[] = patterns
    .filter((pattern) => literalRuns(pattern).some((run) => SKIPPABLE.some((name) => name.includes(run))))
    .map((pattern) => ({ matcher: new GlobMatcher(pattern), full: globToRegExp(pattern), out: [] }));
  if (rules.length === 0) return [];
  // One walk tests every rule, so `**/vendor/a/**` and `**/vendor/b/**` do not
  // each traverse the tree.
  walkPatterns(
    root,
    '',
    rules,
    rules.map((rule) => rule.matcher.start()),
    false,
  );
  // Rule by rule, each in walk order: the order separate walks would give.
  return [...new Set(rules.flatMap((rule) => rule.out))];
}

interface OptInRule {
  matcher: GlobMatcher;
  full: RegExp;
  out: string[];
}

const SKIPPABLE = [...ALWAYS_SKIP, 'build'].filter((name) => !NEVER_INDEX.has(name));

/**
 * A prefix matcher over exactly the tokens globToRegExp produces: a literal
 * code unit, `*` (within a segment), `**` (anything) and `**\/` (zero or more
 * whole segments, i.e. `(?:.*\/)?`). A state packs the token index, whether a
 * `**\/` has started consuming (it may then only finish after a `/`), and
 * whether a literal has matched since the last `/` -- which is what "names the
 * directory" means.
 */
type State = number; // index * 4 + (inside **\/ ? 2 : 0) + (literal seen in this segment ? 1 : 0)
const SEGMENTS = '\u0000',
  ANY = '\u0001',
  STAR = '\u0002';
const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029']);

/** The same placeholder pass globToRegExp makes, in the same order. */
function globTokens(pattern: string): string {
  return pattern
    .replace(/\*\*\//g, SEGMENTS)
    .replace(/\*\*/g, ANY)
    .replace(/\*/g, STAR);
}

/** Literal runs between wildcards and slashes. */
function literalRuns(pattern: string): string[] {
  return globTokens(pattern)
    .split(/[\u0000-\u0002/]+/)
    .filter(Boolean);
}

class GlobMatcher {
  private readonly tokens: string;

  constructor(pattern: string) {
    this.tokens = globTokens(pattern);
  }

  start(): State[] {
    return this.closure([0]);
  }

  /** States after a directory name and its `/`; a skipped name must be named. */
  enter(states: readonly State[], name: string, skipped: boolean): State[] {
    let current = [...states];
    // Code units, as the tokens and the regex both use.
    for (let i = 0; i < name.length && current.length > 0; i++) current = this.step(current, name[i]!);
    if (skipped) current = current.filter((state) => (state & 1) === 1);
    return this.step(current, '/');
  }

  /** Whether a file name completes the pattern from these states. */
  accepts(states: readonly State[], name: string): boolean {
    let current = [...states];
    for (let i = 0; i < name.length && current.length > 0; i++) current = this.step(current, name[i]!);
    return current.some((state) => state >> 2 === this.tokens.length);
  }

  private step(states: readonly State[], char: string): State[] {
    const next: State[] = [];
    const slash = char === '/';
    const terminator = LINE_TERMINATORS.has(char);
    for (const state of states) {
      const index = state >> 2;
      const seen = slash ? 0 : state & 1;
      const token = this.tokens[index];
      if (token === undefined) continue;
      if (token === STAR) {
        if (!slash) next.push(state);
      }
      // The regex's `.` stops at line terminators; so must `**` and `**\/`.
      else if (token === ANY) {
        if (!terminator) next.push((index << 2) | seen);
      } else if (token === SEGMENTS) {
        if (!terminator) next.push((index << 2) | 2 | seen);
        if (slash) next.push((index + 1) << 2);
      } else if (token === char) next.push(((index + 1) << 2) | (slash ? 0 : 1));
    }
    return this.closure(next);
  }

  /** `*` and `**` may match nothing; `**\/` only before it has consumed anything. */
  private closure(states: readonly State[]): State[] {
    const out = new Set<State>();
    const stack = [...states];
    while (stack.length > 0) {
      const state = stack.pop()!;
      if (out.has(state)) continue;
      out.add(state);
      const token = this.tokens[state >> 2];
      const empty = token === STAR || token === ANY || (token === SEGMENTS && (state & 2) === 0);
      if (empty) stack.push((((state >> 2) + 1) << 2) | (state & 1));
    }
    return [...out];
  }
}

/** `states[i]` is rule i's matcher states at `dir`; empty once the rule cannot match below it. */
function walkPatterns(
  root: string,
  dir: string,
  rules: readonly OptInRule[],
  states: readonly (readonly State[])[],
  underSkipped: boolean,
): void {
  let entries;
  try {
    entries = readdirSync(join(root, dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (NEVER_INDEX.has(entry.name)) continue;
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    // Dirents describe the link itself: a symlink is neither, so it is never followed.
    if (entry.isDirectory()) {
      const skipped = isSkippedSegment(entry.name);
      const next = rules.map((rule, i) =>
        states[i]!.length > 0 ? rule.matcher.enter(states[i]!, entry.name, skipped) : [],
      );
      if (next.some((s) => s.length > 0)) walkPatterns(root, path, rules, next, underSkipped || skipped);
    } else if (entry.isFile() && underSkipped) {
      // Both: the alignment that named each skipped directory must also be the
      // one that matches the file name, and the classifier's regex must agree.
      rules.forEach((rule, i) => {
        if (states[i]!.length > 0 && rule.matcher.accepts(states[i]!, entry.name) && rule.full.test(path))
          rule.out.push(path);
      });
    }
  }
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
        try {
          return lstatSync(join(root, p)).isFile();
        } catch {
          return false;
        }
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
