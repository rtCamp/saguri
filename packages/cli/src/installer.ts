import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { parse, modify, applyEdits, type ParseError } from 'jsonc-parser';
import { stateDirectory } from '@saguri/core';
import { SKILL } from './skill.ts';

const START = '<!-- saguri:start -->',
  END = '<!-- saguri:end -->';
const ROUTING =
  'Follow the saguri skill: refs/path/trace/impact for relationships, hook/entity for registrations, show/source for known-symbol behavior, flow for stored flows, brief for discovery. Choose the smallest relevant query and reuse evidence; check sgr status when freshness is in question.';
const BLOCK = `${START}\n${ROUTING}\n${END}`;
const EXCLUDE_START = '# saguri:start',
  EXCLUDE_END = '# saguri:end';
// 1.0.0 left *.saguri.bak files behind; keep them out of sight on a reinstall.
const EXCLUDED = [
  '.saguri/',
  '.claude/skills/saguri/',
  '.agents/saguri/',
  '.claude/hooks/saguri.mjs',
  '.claude/settings.local.json',
  '*.saguri.bak',
];
/** `path` is relative to the project root. 1.0.0 stored it absolute, so read it with `resolve(root,path)`. */
interface Saved {
  path: string;
  before: string | null;
  installed: string;
  kind: 'file' | 'marked' | 'settings' | 'exclude';
}
interface State {
  files: Saved[];
  hookCommand: string | null;
  hookEvents?: string[];
}
export interface InstallOptions {
  root: string;
  skill?: boolean;
  instructions?: boolean;
  hook?: boolean;
  preTool?: boolean;
  local?: boolean;
}
function settings(source: string): any {
  const errors: ParseError[] = [];
  const result = parse(source, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length || !result || typeof result !== 'object' || Array.isArray(result))
    throw new Error('settings file is not a valid JSONC object');
  return result;
}
/** The repository's own ignore file, which git never commits; null outside a git work tree. */
function excludeFile(root: string): string | null {
  try {
    return resolve(
      root,
      execFileSync('git', ['rev-parse', '--git-path', 'info/exclude'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim(),
    );
  } catch {
    return null;
  }
}
/** Relative path to store. In a git worktree the exclude file sits outside the project, so uninstall asks git for it. */
const storedPath = (root: string, file: Saved) =>
  file.kind === 'exclude' ? '.git/info/exclude' : relative(root, resolve(root, file.path));
const edit = (source: string, path: (string | number)[], value: unknown) =>
  applyEdits(source, modify(source, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
const hookSource = `import {readFileSync,writeFileSync,appendFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
try {
  const data=JSON.parse(readFileSync(0,'utf8'));
  const structural=/\\b(hook|handler|callers?|callees?|impact|flow|architecture|schema|dependencies|trace|route|where.*(?:called|used))\\b/i.test(String(data.prompt??''));
  if(structural||data.hook_event_name==='PreToolUse') {
    process.stdout.write(${JSON.stringify(ROUTING + '\n')});
    const directory=join(data.cwd??process.cwd(),'.saguri');
    if(existsSync(directory)&&data.hook_event_name!=='PreToolUse') {
      const path=join(directory,'usage.json');
      const usage=existsSync(path)?JSON.parse(readFileSync(path,'utf8')):{structural_prompts:0,tasks_with_tool:0,tool_calls:0};
      usage.structural_prompts++;usage.current_prompt_used=false;
      writeFileSync(path,JSON.stringify(usage));
      appendFileSync(join(directory,'usage.ndjson'),JSON.stringify({kind:'structural_prompt',session:data.session_id??null,at:Date.now()})+'\\n');
    }
  }
} catch {}
`;
export function install(options: InstallOptions): { written: string[] } {
  const root = resolve(options.root),
    manifest = join(stateDirectory(root), 'install.json');
  const state: State = existsSync(manifest)
    ? JSON.parse(readFileSync(manifest, 'utf8'))
    : { files: [], hookCommand: null };
  for (const file of state.files) file.path = storedPath(root, file);
  const changes: Saved[] = [];
  const add = (path: string, installed: string, kind: Saved['kind'] = 'file') => {
    const before = existsSync(path) ? readFileSync(path, 'utf8') : null;
    changes.push({ path, before, installed, kind });
  };
  if (options.skill !== false)
    for (const base of ['.claude/skills', '.agents']) add(join(root, base, 'saguri', 'SKILL.md'), SKILL);
  // A local install touches no tracked file: the instruction block would edit a shared
  // CLAUDE.md or AGENTS.md, hooks go to the uncommitted settings.local.json, and
  // every path saguri writes is listed in .git/info/exclude instead of .gitignore.
  const local = options.local === true;
  if (local) {
    const path = excludeFile(root);
    if (!path) throw new Error('--local needs a git work tree');
    const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const block = [EXCLUDE_START, ...EXCLUDED, EXCLUDE_END].join('\n');
    const marked = /# saguri:start[\s\S]*?# saguri:end/;
    add(
      path,
      marked.test(before)
        ? before.replace(marked, block)
        : before + (before.endsWith('\n') || !before ? '' : '\n') + block + '\n',
      'exclude',
    );
  }
  if (options.instructions !== false && !local) {
    const path = join(root, existsSync(join(root, 'CLAUDE.md')) ? 'CLAUDE.md' : 'AGENTS.md');
    const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const marked = /<!-- saguri:start -->[\s\S]*?<!-- saguri:end -->/;
    const installed = marked.test(before)
      ? before.replace(marked, BLOCK)
      : before + (before.endsWith('\n') || !before ? '' : '\n') + '\n' + BLOCK + '\n';
    add(path, installed, 'marked');
  }
  if (options.hook !== false) {
    // The hook lives beside the settings that run it, and Claude Code expands
    // $CLAUDE_PROJECT_DIR, so committed settings work in every clone.
    add(join(root, '.claude', 'hooks', 'saguri.mjs'), hookSource);
    const command = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/saguri.mjs"';
    // Older installs ran an absolute path into .saguri/; drop those entries.
    const previous = state.hookCommand !== command ? state.hookCommand : null;
    state.hookCommand = command;
    const path = join(root, '.claude', local ? 'settings.local.json' : 'settings.json');
    let source = existsSync(path) ? readFileSync(path, 'utf8') : '{}\n';
    const parsed = settings(source);
    const events = ['UserPromptSubmit', ...(options.preTool ? ['PreToolUse'] : [])];
    for (const event of new Set([...events, ...(previous ? (state.hookEvents ?? []) : [])])) {
      const original = parsed.hooks?.[event] ?? [];
      if (!Array.isArray(original)) throw new Error(`hooks.${event} must be an array`);
      let list = previous
        ? original
            .map((entry: any) => ({
              ...entry,
              hooks: (entry.hooks ?? []).filter((hook: any) => hook.command !== previous),
            }))
            .filter((entry: any) => entry.hooks.length)
        : original;
      if (
        events.includes(event) &&
        !list.some((entry: any) => entry.hooks?.some((hook: any) => hook.command === command))
      ) {
        state.hookEvents = [...new Set([...(state.hookEvents ?? []), event])];
        list = [
          ...list,
          {
            ...(event === 'PreToolUse' ? { matcher: 'Grep|Glob' } : {}),
            hooks: [{ type: 'command', command }],
          },
        ];
      }
      if (JSON.stringify(list) !== JSON.stringify(original))
        source = edit(source, ['hooks', event], list.length ? list : undefined);
    }
    settings(source);
    add(path, source, 'settings');
  }
  // Validate every change before writing any file.
  for (const change of changes) {
    mkdirSync(join(change.path, '..'), { recursive: true });
    writeFileSync(change.path, change.installed);
    const path = storedPath(root, change);
    const existing = state.files.find((file) => file.path === path);
    if (existing) existing.installed = change.installed;
    else state.files.push({ ...change, path });
  }
  writeFileSync(manifest, JSON.stringify(state, null, 2) + '\n');
  return { written: changes.map((change) => change.path) };
}
export function uninstall(target: string): { removed: string[] } {
  const root = resolve(target);
  if (!existsSync(join(root, '.saguri', 'install.json'))) return { removed: [] };
  const directory = stateDirectory(root),
    manifest = join(directory, 'install.json');
  const state: State = JSON.parse(readFileSync(manifest, 'utf8'));
  const removed: string[] = [];
  for (const saved of state.files) {
    const path = saved.kind === 'exclude' ? excludeFile(root) : resolve(root, saved.path);
    if (!path || !existsSync(path)) continue;
    const current = readFileSync(path, 'utf8');
    let content: string | null = current;
    if (saved.kind === 'settings') {
      const parsed = settings(current);
      for (const event of state.hookEvents ?? []) {
        const list = parsed.hooks?.[event];
        if (!Array.isArray(list)) continue;
        const next = list
          .map((entry: any) => ({
            ...entry,
            hooks: (entry.hooks ?? []).filter((hook: any) => hook.command !== state.hookCommand),
          }))
          .filter((entry: any) => entry.hooks.length);
        if (JSON.stringify(next) !== JSON.stringify(list))
          content = edit(content!, ['hooks', event], next.length ? next : undefined);
      }
      if (
        content !== null &&
        !Object.keys(settings(content).hooks ?? {}).length &&
        !settings(saved.before ?? '{}').hooks
      )
        content = edit(content, ['hooks'], undefined);
      if (
        content !== null &&
        saved.before !== null &&
        JSON.stringify(settings(content)) === JSON.stringify(settings(saved.before))
      )
        content = saved.before;
    } else if (saved.kind === 'marked')
      content = current.replace(/\n?<!-- saguri:start -->[\s\S]*?<!-- saguri:end -->\n?/, '');
    else if (saved.kind === 'exclude') content = current.replace(/# saguri:start[\s\S]*?# saguri:end\n?/, '');
    else if (current === saved.installed) content = saved.before;
    // A settings file saguri created and that now holds nothing goes away with it.
    if (
      saved.kind === 'settings' &&
      saved.before === null &&
      content !== null &&
      !Object.keys(settings(content)).length
    )
      content = null;
    if (content === null || (saved.before === null && !content.trim())) unlinkSync(path);
    else writeFileSync(path, content);
    removed.push(path);
  }
  unlinkSync(manifest);
  if (readdirSync(directory).every((name) => name === '.gitignore')) rmSync(directory, { recursive: true });
  return { removed };
}
