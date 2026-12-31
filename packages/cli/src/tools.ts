import type { ToolDef } from '@saguri/tools';
import { MERMAID_COMMANDS } from './mermaid.ts';

/**
 * The task-shaped tools as CLI subcommands.
 *
 * There is one definition of the agent surface -- `buildTools` in the MCP
 * package -- and two transports over it. This is the second: v1 hands an agent
 * a binary and a skill rather than an MCP config file per harness, so every
 * tool has to be callable as `sgr <tool> <arg> [--flag value]`.
 *
 * The mapping is mechanical on purpose. Nothing here names a tool or a
 * parameter, so a tool added to `buildTools` is a subcommand the moment it
 * exists, with its schema as its help text. A hand-written case per tool would
 * be a second place to forget one.
 */

/** Flags that mean something to the CLI itself, whatever tool is running. */
export const GLOBAL_FLAGS: readonly string[] = [
  'json',
  'compact',
  'local',
  'repo',
  'help',
  'h',
  'budget',
  'cursor',
  'body',
  'format',
];

interface Property {
  type?: string;
  description?: string;
}

function properties(tool: ToolDef): Record<string, Property> {
  return (tool.inputSchema.properties ?? {}) as Record<string, Property>;
}

function required(tool: ToolDef): string[] {
  const value = tool.inputSchema.required;
  return Array.isArray(value) ? value.map(String) : [];
}

/**
 * Every tool parameter, in both spellings.
 *
 * Schemas use snake_case because that is what the MCP tools publish, but a
 * flag is usually typed with dashes. Both reach the same parameter; neither is
 * the canonical one.
 */
export function toolFlagNames(tools: readonly ToolDef[]): Set<string> {
  const names = new Set<string>();
  for (const tool of tools) {
    for (const name of Object.keys(properties(tool))) {
      names.add(name);
      names.add(name.replaceAll('_', '-'));
    }
  }
  return names;
}

function flagValue(flags: ReadonlyMap<string, string | true>, name: string): string | true | undefined {
  const dashed = name.replaceAll('_', '-');
  return flags.get(name) ?? flags.get(dashed);
}

/**
 * Build a tool's argument object from a command line.
 *
 * Required parameters may be positional, in schema order, so the common call
 * stays short: `sgr callers wp_insert_post`. A tool whose single required
 * parameter is prose takes the whole rest of the line, because
 * `sgr context_pack change how revisions are saved` is how anyone would type
 * it -- quoting is a thing to forget, and forgetting it would otherwise search
 * for the first word only.
 */
export function toolArgs(
  tool: ToolDef,
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
): Record<string, unknown> {
  const props = properties(tool);
  const args: Record<string, unknown> = {};

  const known = new Set<string>([...GLOBAL_FLAGS]);
  for (const name of Object.keys(props)) {
    known.add(name);
    known.add(name.replaceAll('_', '-'));
  }
  for (const flag of flags.keys()) {
    if (known.has(flag)) continue;
    const expected = Object.keys(props);
    throw new Error(
      `unknown option "--${flag}" for ${tool.name}${expected.length ? `; it takes ${expected.map((e) => `--${e.replaceAll('_', '-')}`).join(', ')}` : ' (it takes no options)'}`,
    );
  }

  for (const [name, spec] of Object.entries(props)) {
    const raw = flagValue(flags, name);
    if (raw === undefined) continue;
    if (spec.type === 'boolean') {
      args[name] = raw === true || raw === 'true';
      continue;
    }
    if (raw === true) throw new Error(`--${name.replaceAll('_', '-')} needs a value`);
    if (spec.type === 'number') {
      const value = Number(raw);
      if (!Number.isFinite(value))
        throw new Error(`--${name.replaceAll('_', '-')} must be a number, got "${raw}"`);
      args[name] = value;
    } else {
      // Arrays stay strings: the tools accept a comma-separated list or a real
      // array, and splitting here would duplicate that rule.
      args[name] = raw;
    }
  }

  const unfilled = required(tool).filter((name) => args[name] === undefined);
  const rest = positional.filter((p) => p.length > 0);
  if (unfilled.length === 1 && props[unfilled[0]!]?.type === 'string') {
    if (rest.length > 0) args[unfilled[0]!] = rest.join(' ');
  } else {
    unfilled.forEach((name, i) => {
      const value = rest[i];
      if (value !== undefined) args[name] = value;
    });
  }

  const missing = required(tool).filter((name) => args[name] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `${tool.name} needs ${missing.map((m) => `<${m}>`).join(' ')}\n\nusage: sgr ${usage(tool)}`,
    );
  }

  return args;
}

/** `callers <symbol> [--limit n] [--provenance ...]` */
export function usage(tool: ToolDef): string {
  const props = properties(tool);
  const req = new Set(required(tool));
  const parts = Object.entries(props).map(([name, spec]) =>
    req.has(name)
      ? `<${name}>`
      : `[--${name.replaceAll('_', '-')}${spec.type === 'boolean' ? '' : spec.type === 'number' ? ' n' : spec.type === 'array' ? ' a,b' : ' v'}]`,
  );
  return [tool.name, ...parts].join(' ');
}

/** Full help for one tool: what it answers, and every parameter it takes. */
export function help(tool: ToolDef): string {
  const props = properties(tool);
  const req = new Set(required(tool));
  const lines = [`usage: sgr ${usage(tool)}`, '', tool.description, ''];
  for (const [name, spec] of Object.entries(props)) {
    const label = req.has(name) ? `<${name}>` : `--${name.replaceAll('_', '-')}`;
    lines.push(`  ${label.padEnd(18)} ${spec.description ?? ''}`);
  }
  lines.push(
    '',
    'Default: compact text. --compact: complete records in JSON tables. --json: conventional JSON records. Choose one flag.',
  );
  if (MERMAID_COMMANDS.includes(tool.name)) lines.push('--format mermaid: a Mermaid flowchart instead.');
  return `${lines.join('\n')}\n`;
}
