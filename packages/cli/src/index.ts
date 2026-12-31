import { existsSync, readFileSync } from 'node:fs';

import { GraphDb, SCHEMA_VERSION, repoId, resolveRoot } from '@saguri/core';
import { buildRegistry } from '@saguri/registry/packs';

/** The root manifest is the one version source: `dist/package.json` and the
 * published package carry the same file at the same relative path, and the
 * index identity reads it too. */
export const VERSION: string = JSON.parse(
  readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
).version;

const USAGE = `saguri ${VERSION} — an offline code graph

usage: sgr <command> [options]

  index <repo>          update graph, flows and clusters
  install <repo>        install skill, marked instructions and prompt hook
  uninstall <repo>      remove owned installation additions
  skill                 print the generated agent skill
  doctor                verify runtime, database and packs
  version               print the version

Index options: --json --full --no-clusters --clusters-only --workers <n> --no-parallel --canonical --source-sha <sha>
Query options: --repo <path> --json | --compact --budget <tokens> --cursor <value> --body
Diagrams: --format mermaid with path, trace, impact and flow --symbol <entry>
Status: --verify checks files on disk; default reads the last-index snapshot.
Install: --no-skill --no-instructions --no-hook --pre-tool --local (untracked: git info/exclude, settings.local.json, no instruction block)
`;

interface Args {
  command: string;
  positional: string[];
  flags: Map<string, string | true>;
}

/**
 * Flags that take a value in the `--flag value` form.
 *
 * Listing them is not pedantry. Consuming the next token for *any* flag means
 * `index --local /some/path` parses as `{local: '/some/path'}` with no
 * positional left: `--local` silently stops being local, and the path is
 * ignored in favour of the working directory. It indexes the wrong tree and
 * reports success. Anything not listed here is a boolean and never eats an
 * argument; `--flag=value` keeps working regardless, so an unknown value flag
 * has a spelling that still works.
 */
export const VALUE_FLAGS = new Set([
  'workers',
  'cursor',
  'source-sha',
  'fanout',
  'budget',
  'format',
  'port',
  'repo',
  'dir',
  // Tool parameters. Listed rather than derived because parsing must not
  // depend on building the registry, and a missing one here is not a parse
  // error -- `--limit 5` would quietly become `{limit: true}` plus a stray
  // positional. `tools.test.ts` asserts this set still covers every tool
  // schema, so adding a parameter cannot skip this list unnoticed.
  'query',
  'find',
  'context',
  'lines',
  'limit',
  'name',
  'kind',
  'framework',
  'symbol',
  'depth',
  'min_confidence',
  'min-confidence',
  'provenance',
  'from',
  'to',
  'max_depth',
  'max-depth',
]);

export function parseArgs(argv: readonly string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) {
      flags.set(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    const next = argv[i + 1];
    if (VALUE_FLAGS.has(body) && next !== undefined && !next.startsWith('--')) {
      flags.set(body, next);
      i++;
    } else {
      flags.set(body, true);
    }
  }

  return { command: positional.shift() ?? 'help', positional, flags };
}

type Command = (args: Args & { json: boolean; root: string }) => number | Promise<number>;

const print = (text: string) => void process.stdout.write(text);

const showVersion: Command = ({ json }) => {
  print(json ? `${JSON.stringify({ version: VERSION, schemaVersion: SCHEMA_VERSION })}\n` : `${VERSION}\n`);
  return 0;
};

const showHelp: Command = async () => {
  const { buildCommands } = await import('@saguri/tools');
  const { usage } = await import('./tools.ts');
  const commands = buildCommands(buildRegistry()).map((tool) => '  sgr ' + usage(tool));
  print(`${USAGE}\nCommands:\n${commands.join('\n')}\n`);
  return 0;
};

const initialise: Command = ({ root, json }) => {
  const db = GraphDb.open({ root, local: true });
  db.setMeta('created_at', String(Date.now()));
  const info = { ...db.info };
  db.close();
  print(
    json
      ? `${JSON.stringify(info)}\n`
      : `initialised ${info.path}\n  repo ${info.repo}\n  schema v${info.schemaVersion}\n`,
  );
  return 0;
};

const runDoctor: Command = async ({ root, json }) => {
  const { doctor } = await import('./doctor.ts');
  const report = doctor(root, VERSION);
  if (json) print(`${JSON.stringify(report, null, 2)}\n`);
  else
    for (const { ok, name, detail } of report.checks)
      print(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}\n`);
  return report.ok ? 0 : 1;
};

const runIndex: Command = async ({ root, flags, json }) => {
  const { ingest } = await import('./pipeline.ts');
  const report = await ingest(root, flags);
  print(
    json
      ? JSON.stringify(report) + '\n'
      : `indexed ${root} in ${report.seconds.toFixed(2)}s\n${JSON.stringify(report, null, 2)}\n`,
  );
  return report.status === 'ok' ? 0 : 1;
};

const runQuery: Command = async ({ positional, flags, json }) => {
  const text = positional.join(' ').trim();
  if (!text) throw new Error('usage: sgr query <text>');
  const { contextPack } = await import('@saguri/query');
  const db = GraphDb.open({ root: resolveRoot(), local: true, readonly: true });
  try {
    const pack = contextPack(db, text, flags.get('budget') ? { budget: Number(flags.get('budget')) } : {});
    if (json) {
      print(`${JSON.stringify(pack, null, 2)}\n`);
      return 0;
    }
    for (const sym of pack.symbols) {
      print(`${sym.qname}  ${sym.path}:${sym.lineStart}  (${sym.why})\n`);
      if (sym.signature) print(`    ${sym.signature}\n`);
    }
    for (const hook of pack.hooks)
      print(`hook ${hook.kind} "${hook.name}": ${hook.handlers.length} handlers\n`);
    if (pack.truncated) print('  (truncated to fit the budget)\n');
    return 0;
  } finally {
    db.close();
  }
};

const runViz: Command = async ({ root, flags }) => {
  const { serveViz } = await import('@saguri/viz');
  const db = GraphDb.open({ root, local: true, readonly: true });
  const port = Number(flags.get('port') ?? 3737);
  const handle = serveViz({ db, registry: buildRegistry(), port });
  print(`saguri visualizer on ${handle.url}\n  ctrl-c to stop\n`);
  await new Promise<void>((resolve) => {
    const stop = () => {
      handle.stop();
      db.close();
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
  return 0;
};

const runInstall: Command = async ({ root, flags }) => {
  const { install } = await import('./installer.ts');
  const result = install({
    root,
    skill: !flags.get('no-skill'),
    instructions: !flags.get('no-instructions'),
    hook: !flags.get('no-hook'),
    preTool: flags.get('pre-tool') === true,
    local: flags.get('local') === true,
  });
  print(JSON.stringify(result) + '\n');
  return 0;
};

const runUninstall: Command = async ({ root }) => {
  const { uninstall } = await import('./installer.ts');
  print(JSON.stringify(uninstall(root)) + '\n');
  return 0;
};

const runSkill: Command = async ({ positional, flags, json }) => {
  const { SKILL, installSkill } = await import('./skill.ts');
  if (positional[0] !== 'install') {
    if (positional.length > 0) throw new Error(`usage: sgr skill [install]`);
    print(SKILL);
    return 0;
  }
  const dir = flags.get('dir');
  const written = installSkill({
    user: flags.get('user') === true,
    ...(typeof dir === 'string' ? { dir } : {}),
  });
  if (json) print(`${JSON.stringify({ written }, null, 2)}\n`);
  else for (const file of written) print(`wrote ${file}\n`);
  return 0;
};

const listTools: Command = async ({ json }) => {
  const { usage } = await import('./tools.ts');
  const { buildCommands } = await import('@saguri/tools');
  const tools = buildCommands(buildRegistry());
  if (json) {
    const listed = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    print(`${JSON.stringify(listed, null, 2)}\n`);
    return 0;
  }
  for (const tool of tools) print(`sgr ${usage(tool)}\n    ${firstSentence(tool.description)}\n`);
  print('\nsgr <tool> --help for the full description and every argument.\n');
  return 0;
};

const runTool: Command = async ({ command, positional, flags, json }) => {
  const { buildTools, buildCommands, toolsByName } = await import('@saguri/tools');
  const registry = buildRegistry();
  const tool = toolsByName([...buildTools(registry), ...buildCommands(registry)]).get(command);
  if (!tool) {
    process.stderr.write(`unknown command "${command}"\n\n${USAGE}`);
    return 2;
  }
  const { toolArgs, help } = await import('./tools.ts');
  if (flags.get('help') === true || flags.get('h') === true) {
    print(help(tool));
    return 0;
  }
  const { mermaid } = await import('./mermaid.ts');
  if (flags.has('format')) await checkDiagram(command, flags);

  const repo = flags.get('repo');
  const root = resolveRoot(typeof repo === 'string' ? repo : undefined);
  const db = openIndexed(root);
  try {
    const args = toolArgs(tool, positional, flags);
    const result = tool.run(db, args);
    const { formatResult } = await import('./output.ts');
    const budget = flags.has('budget') ? { budget: Number(flags.get('budget')) } : {};
    const cursor = flags.get('cursor');
    const text = flags.has('format')
      ? mermaid(db, command, args, result, budget.budget)
      : formatResult(result, {
          json,
          compact: flags.get('compact') === true,
          ...budget,
          ...(typeof cursor === 'string' ? { cursor } : {}),
          body: flags.get('body') === true,
        }).text;
    print(text);
    const { logCommand, staleNotice } = await import('./fast-status.ts');
    const notice = staleNotice(root);
    if (notice) process.stderr.write(notice);
    logCommand(root, command);
    return 0;
  } finally {
    db.close();
  }
};

/** Refuses `--format` where no diagram can be drawn, before the index is opened. */
async function checkDiagram(command: string, flags: Args['flags']): Promise<void> {
  const { MERMAID_COMMANDS } = await import('./mermaid.ts');
  if (flags.get('format') !== 'mermaid') throw new Error('--format takes one value: mermaid');
  if (!MERMAID_COMMANDS.includes(command))
    throw new Error(`--format mermaid works with ${MERMAID_COMMANDS.join(', ')}`);
  const clash = ['json', 'compact', 'cursor'].find((flag) => flags.has(flag));
  if (clash) throw new Error(`use either --format mermaid or --${clash}`);
}

const COMMANDS: Record<string, Command> = {
  version: showVersion,
  '--version': showVersion,
  '-v': showVersion,
  help: showHelp,
  '--help': showHelp,
  '-h': showHelp,
  init: initialise,
  doctor: runDoctor,
  index: runIndex,
  query: runQuery,
  viz: runViz,
  install: runInstall,
  uninstall: runUninstall,
  skill: runSkill,
  tools: listTools,
};

/**
 * Every task-shaped tool is a subcommand, resolved by name against the
 * same definitions the skill documents. Reached when no command above
 * matches, because the tool list is data, not syntax.
 */
export async function run(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  const command = Object.hasOwn(COMMANDS, args.command) ? COMMANDS[args.command]! : runTool;
  return command({ ...args, json: args.flags.get('json') === true, root: resolveRoot(args.positional[0]) });
}

const firstSentence = (text: string): string => text.split('. ')[0]!.replace(/\.$/, '');

/**
 * Open an index for reading, and say so plainly when there is not one.
 *
 * A readonly open of a path that does not exist fails inside SQLite with
 * "unable to open database file", which reads like a broken installation
 * rather than the one thing it actually is: this repository has never been
 * indexed. An agent that gets the SQLite message has no idea what to do next.
 */
function openIndexed(root: string): GraphDb {
  try {
    return GraphDb.open({ root, local: true, readonly: true });
  } catch (error) {
    const path = GraphDb.defaultPath(root, repoId(root), true);
    if (!existsSync(path)) {
      throw new Error(`no index for ${root} — run "sgr index" there first`);
    }
    throw error;
  }
}
