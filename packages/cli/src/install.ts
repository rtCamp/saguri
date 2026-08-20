import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

/**
 * Harness integration.
 *
 * Every one of these agents speaks MCP over stdio, so the integration is the
 * same server behind four different config formats. The binary is
 * self-contained, so nothing here has to install a runtime.
 */

export type Harness = 'claude-code' | 'codex' | 'opencode' | 'cursor';
export type Scope = 'project' | 'user';

export const HARNESSES: readonly Harness[] = ['claude-code', 'codex', 'opencode', 'cursor'];

export interface InstallOptions {
  harness: Harness;
  scope: Scope;
  root: string;
  /** Executable to invoke. */
  command: string;
  /** Arguments that must precede the subcommand. Empty for a compiled binary;
   *  the script path when running from source under `bun`. */
  argsPrefix?: readonly string[];
  /** Framework-specific lines contributed by packs, appended to the guide. */
  guidance?: readonly string[];
}

export interface InstallResult {
  harness: Harness;
  scope: Scope;
  files: string[];
  notes: string[];
}

function configPath(harness: Harness, scope: Scope, root: string): string {
  const home = homedir();
  switch (harness) {
    case 'claude-code':
      return scope === 'project' ? join(root, '.mcp.json') : join(home, '.claude.json');
    case 'codex':
      return join(home, '.codex', 'config.toml');
    case 'opencode':
      return scope === 'project' ? join(root, 'opencode.json') : join(home, '.config', 'opencode', 'opencode.json');
    case 'cursor':
      return scope === 'project' ? join(root, '.cursor', 'mcp.json') : join(home, '.cursor', 'mcp.json');
  }
}

function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    // A malformed config is the user's file; never silently overwrite it.
    throw new Error(`${path} is not valid JSON — fix or move it, then retry`);
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function install(options: InstallOptions): InstallResult {
  const { harness, scope, root, command } = options;
  const path = configPath(harness, scope, root);
  const files: string[] = [];
  const notes: string[] = [];

  const prefix = options.argsPrefix ?? [];
  const args = [...prefix, 'mcp', root];
  const server = { command, args };

  if (harness === 'codex') {
    // Codex uses TOML. Append a stanza rather than parse and rewrite, and skip
    // if one is already present, so a hand-edited config is left alone.
    let existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
    // Drop a stanza left by the pre-rename name, or the harness ends up
    // launching two servers over the same index.
    if (existing.includes('[mcp_servers.codegraph]')) {
      existing = existing.replace(/\n*\[mcp_servers\.codegraph\]\n(?:(?!\[).*\n)*/g, '\n');
      notes.push('removed the old `codegraph` stanza');
    }
    if (existing.includes('[mcp_servers.saguri]')) {
      notes.push('saguri already configured; left unchanged');
    } else {
      const stanza = [
        '',
        '[mcp_servers.saguri]',
        `command = ${JSON.stringify(command)}`,
        `args = ${JSON.stringify(args)}`,
        '',
      ].join('\n');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, existing + stanza);
      files.push(path);
    }
  } else {
    const config = readJson(path);
    const key = harness === 'opencode' ? 'mcp' : 'mcpServers';
    const servers = (config[key] as Record<string, unknown>) ?? {};

    // Same reason as the Codex stanza above: a config written before the
    // rename still points at `codegraph`, and leaving it registers a second
    // server over the same index.
    if ('codegraph' in servers) {
      delete servers.codegraph;
      notes.push('removed the old `codegraph` server');
    }

    if (harness === 'opencode') {
      servers.saguri = { type: 'local', command: [command, ...args], enabled: true };
    } else {
      servers.saguri = server;
    }

    config[key] = servers;
    writeJson(path, config);
    files.push(path);
  }

  // A short usage note alongside the config: most agent token waste is
  // flailing -- wrong tool, re-query, unnecessary file reads -- and telling the
  // agent the vocabulary up front is worth more than any single tool tweak.
  const guidePath =
    scope === 'project'
      ? join(root, harness === 'claude-code' ? 'CLAUDE.md' : 'AGENTS.md')
      : '';
  if (guidePath && !existsSync(guidePath)) {
    writeFileSync(guidePath, GUIDE + (options.guidance ?? []).map((g) => `- ${g}\n`).join(''));
    files.push(guidePath);
  } else if (guidePath) {
    notes.push(`${guidePath} exists; add the saguri section yourself if you want it`);
  }

  return { harness, scope, files, notes };
}

const GUIDE = `# Working in this repository

A \`saguri\` index is available over MCP. Prefer it to grepping.

- \`context_pack\` — start here. Give it the task in words; it returns matching
  symbols with signatures, docs and inline source, plus one hop of callers and
  callees, in a single call.
- \`resolve_hook\` — every handler of a framework hook, ordered by priority,
  across plugin, theme and core boundaries.
- \`impact_of\` — what breaks if a symbol changes, including through hooks.
- \`callers\` / \`callees\` — exact file:line call sites, so you do not need to
  open a file to find them.
- \`status\` — check this first if results look wrong; the index may be stale.

Edges carry a confidence score. Anything at 0.25 is an ambiguous name match and
should be treated as a lead, not a fact.
`;
