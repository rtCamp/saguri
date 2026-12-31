import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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

class NotImplemented extends Error {
  constructor(command: string, milestone: string) {
    super(`"${command}" lands in ${milestone}. Run "sgr doctor" to verify the install.`);
    this.name = 'NotImplemented';
  }
}

export async function run(argv: readonly string[]): Promise<number> {
  const { command, positional, flags } = parseArgs(argv);
  const json = flags.get('json') === true;
  const local = true;
  const root = resolveRoot(positional[0]);

  switch (command) {
    case 'version':
    case '--version':
    case '-v':
      process.stdout.write(
        json ? `${JSON.stringify({ version: VERSION, schemaVersion: SCHEMA_VERSION })}\n` : `${VERSION}\n`,
      );
      return 0;

    case 'help':
    case '--help':
    case '-h':
      const { buildCommands } = await import('@saguri/tools');
      const { usage } = await import('./tools.ts');
      process.stdout.write(
        USAGE +
          '\nCommands:\n' +
          buildCommands(buildRegistry())
            .map((tool) => '  sgr ' + usage(tool))
            .join('\n') +
          '\n',
      );
      return 0;

    case 'init': {
      const db = GraphDb.open({ root, local });
      db.setMeta('created_at', String(Date.now()));
      const info = { ...db.info };
      db.close();
      process.stdout.write(
        json
          ? `${JSON.stringify(info)}\n`
          : `initialised ${info.path}\n  repo ${info.repo}\n  schema v${info.schemaVersion}\n`,
      );
      return 0;
    }

    case 'doctor': {
      const report = await doctor(root, local);
      if (json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        for (const check of report.checks) {
          process.stdout.write(
            `${check.ok ? 'ok  ' : 'FAIL'}  ${check.name}${check.detail ? `  — ${check.detail}` : ''}\n`,
          );
        }
      }
      return report.ok ? 0 : 1;
    }

    case 'index': {
      const { ingest } = await import('./pipeline.ts');
      const report = await ingest(root, flags);
      process.stdout.write(
        json
          ? JSON.stringify(report) + '\n'
          : `indexed ${root} in ${report.seconds.toFixed(2)}s\n${JSON.stringify(report, null, 2)}\n`,
      );
      return report.status === 'ok' ? 0 : 1;
    }
    case 'query': {
      const text = positional.join(' ').trim();
      if (!text) throw new Error('usage: sgr query <text>');
      const qmod = await import('@saguri/query');
      const db = GraphDb.open({ root: resolveRoot(), local, readonly: true });
      try {
        const pack = qmod.contextPack(db, text, {
          ...(flags.get('budget') ? { budget: Number(flags.get('budget')) } : {}),
        });
        if (json) {
          process.stdout.write(`${JSON.stringify(pack, null, 2)}\n`);
        } else {
          for (const sym of pack.symbols) {
            process.stdout.write(`${sym.qname}  ${sym.path}:${sym.lineStart}  (${sym.why})\n`);
            if (sym.signature) process.stdout.write(`    ${sym.signature}\n`);
          }
          for (const hook of pack.hooks) {
            process.stdout.write(`hook ${hook.kind} "${hook.name}": ${hook.handlers.length} handlers\n`);
          }
          if (pack.truncated) process.stdout.write('  (truncated to fit the budget)\n');
        }
        return 0;
      } finally {
        db.close();
      }
    }

    case 'viz': {
      const { serveViz } = await import('@saguri/viz');
      const db = GraphDb.open({ root, local, readonly: true });
      const port = Number(flags.get('port') ?? 3737);
      const handle = serveViz({ db, registry: buildRegistry(), port });
      process.stdout.write(`saguri visualizer on ${handle.url}\n  ctrl-c to stop\n`);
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
    }

    case 'install': {
      const { install } = await import('./installer.ts');
      const result = install({
        root,
        skill: !flags.get('no-skill'),
        instructions: !flags.get('no-instructions'),
        hook: !flags.get('no-hook'),
        preTool: flags.get('pre-tool') === true,
        local: flags.get('local') === true,
      });
      process.stdout.write(JSON.stringify(result) + '\n');
      return 0;
    }
    case 'uninstall': {
      const { uninstall } = await import('./installer.ts');
      process.stdout.write(JSON.stringify(uninstall(root)) + '\n');
      return 0;
    }

    case 'skill': {
      const { SKILL, installSkill } = await import('./skill.ts');
      if (positional[0] !== 'install') {
        if (positional.length > 0) throw new Error(`usage: sgr skill [install]`);
        process.stdout.write(SKILL);
        return 0;
      }
      const dir = flags.get('dir');
      const written = installSkill({
        user: flags.get('user') === true,
        ...(typeof dir === 'string' ? { dir } : {}),
      });
      if (json) process.stdout.write(`${JSON.stringify({ written }, null, 2)}\n`);
      else for (const file of written) process.stdout.write(`wrote ${file}\n`);
      return 0;
    }

    case 'tools': {
      const { buildTools } = await import('@saguri/tools');
      const { usage: toolUsage } = await import('./tools.ts');
      const { buildCommands } = await import('@saguri/tools');
      const tools = buildCommands(buildRegistry());
      if (json) {
        process.stdout.write(
          `${JSON.stringify(
            tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
            null,
            2,
          )}\n`,
        );
      } else {
        for (const tool of tools) {
          process.stdout.write(`sgr ${toolUsage(tool)}\n    ${firstSentence(tool.description)}\n`);
        }
        process.stdout.write('\nsgr <tool> --help for the full description and every argument.\n');
      }
      return 0;
    }

    // Every task-shaped tool is a subcommand, resolved by name against the
    // same definitions the skill documents. Reached here rather than in a
    // case of its own because the tool list is data, not syntax.
    default: {
      const { buildTools, toolsByName } = await import('@saguri/tools');
      const { buildCommands } = await import('@saguri/tools');
      const registry = buildRegistry();
      const tool = toolsByName([...buildTools(registry), ...buildCommands(registry)]).get(command);
      if (!tool) {
        process.stderr.write(`unknown command "${command}"\n\n${USAGE}`);
        return 2;
      }

      const { toolArgs, help } = await import('./tools.ts');
      if (flags.get('help') === true || flags.get('h') === true) {
        process.stdout.write(help(tool));
        return 0;
      }

      const { MERMAID_COMMANDS, mermaid } = await import('./mermaid.ts');
      const drawn = flags.has('format');
      if (drawn) {
        if (flags.get('format') !== 'mermaid') throw new Error('--format takes one value: mermaid');
        if (!MERMAID_COMMANDS.includes(command))
          throw new Error(`--format mermaid works with ${MERMAID_COMMANDS.join(', ')}`);
        const clash = ['json', 'compact', 'cursor'].find((flag) => flags.has(flag));
        if (clash) throw new Error(`use either --format mermaid or --${clash}`);
      }

      const repo = flags.get('repo');
      const queryRoot = resolveRoot(typeof repo === 'string' ? repo : undefined);
      const db = openIndexed(queryRoot, local);
      try {
        const args = toolArgs(tool, positional, flags);
        const result = tool.run(db, args);
        const { formatResult } = await import('./output.ts');
        const budget = flags.has('budget') ? { budget: Number(flags.get('budget')) } : {};
        const formatted = drawn
          ? { text: mermaid(db, command, args, result, budget.budget) }
          : formatResult(result, {
              json,
              compact: flags.get('compact') === true,
              ...budget,
              ...(typeof flags.get('cursor') === 'string' ? { cursor: String(flags.get('cursor')) } : {}),
              body: flags.get('body') === true,
            });
        process.stdout.write(formatted.text);
        const { logCommand, staleNotice } = await import('./fast-status.ts');
        const notice = staleNotice(queryRoot);
        if (notice) process.stderr.write(notice);
        logCommand(queryRoot, command);
        return 0;
      } finally {
        db.close();
      }
    }
  }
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
function openIndexed(root: string, local: boolean, readonly = true): GraphDb {
  try {
    return GraphDb.open({ root, local, readonly });
  } catch (error) {
    const path = GraphDb.defaultPath(root, repoId(root), local);
    if (!existsSync(path)) {
      throw new Error(`no index for ${root} — run "sgr index" there first`);
    }
    throw error;
  }
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  checks: DoctorCheck[];
}

async function doctor(root: string, local: boolean): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  checks.push({
    name: 'runtime',
    ok: Number(process.versions.node.split('.')[0]) >= 24,
    detail: `node ${process.versions.node} (24+ required)`,
  });

  let db: GraphDb | null = null;
  try {
    db = GraphDb.open({ root, local, path: ':memory:' });
    checks.push({ name: 'sqlite opens', ok: true });
    checks.push({
      name: 'schema migrates',
      ok: db.userVersion() === SCHEMA_VERSION,
      detail: `v${db.userVersion()} of ${SCHEMA_VERSION}`,
    });

    db.setMeta('doctor', 'ok');
    checks.push({ name: 'read/write', ok: db.getMeta('doctor') === 'ok' });

    const tables = db.db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => r.name)
      .filter((n) => !n.startsWith('sqlite_') && !n.startsWith('symbol_fts_'));
    checks.push({ name: 'tables', ok: tables.length >= 9, detail: tables.join(', ') });
  } catch (error) {
    checks.push({ name: 'sqlite', ok: false, detail: (error as Error).message });
  } finally {
    db?.close();
  }

  try {
    const registry = buildRegistry();
    checks.push({
      name: 'registry',
      ok: true,
      detail: `${registry.packs().length} packs, ${registry.edgeKinds().length} edge kinds, ${registry.extensions().length} extensions`,
    });
  } catch (error) {
    checks.push({ name: 'registry', ok: false, detail: (error as Error).message });
  }

  return { ok: checks.every((c) => c.ok), version: VERSION, checks };
}
