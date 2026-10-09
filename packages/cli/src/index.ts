import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { GraphDb, SCHEMA_VERSION, repoId, resolveRoot } from '@saguri/core';
import { buildRegistry } from '@saguri/registry/packs';

export const VERSION = '0.1.0';

const USAGE = `saguri ${VERSION} — a code knowledge graph for AI coding agents

usage: sgr <command> [options]

  init [path]            create the index for a repository
  index [path]           parse, index and resolve a repository
  query <text>           retrieve a context pack for a task, in words
  tools                  list the tools an agent calls, with their arguments
  <tool> [args]          run one of them, e.g. sgr callers <symbol>
  skill                  print the agent skill to stdout
  skill install          write it where this project's agents look for it
  viz [path]             serve the browser visualizer
  doctor [path]          verify this installation actually works
  version                print the version

options:
  --local                store the index in <repo>/.saguri instead of ~/.saguri
  --json                 machine-readable output
  --full                 re-index everything, ignoring content hashes
  --port <n>             visualizer port (default 3737)
  --repo <path>          which repository's index to read (default: cwd)
  --user                 skill install: write under $HOME, not this repository
  --dir <path>           skill install: write to one directory and nowhere else

A tool answers JSON, and "sgr <tool> --help" prints its arguments. The skill is
what teaches an agent to call them, and "sgr skill install" puts it in place.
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
  'budget',
  'port',
  'repo',
  'dir',
  // Tool parameters. Listed rather than derived because parsing must not
  // depend on building the registry, and a missing one here is not a parse
  // error -- `--limit 5` would quietly become `{limit: true}` plus a stray
  // positional. `tools.test.ts` asserts this set still covers every tool
  // schema, so adding a parameter cannot skip this list unnoticed.
  'query',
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
  const local = flags.get('local') === true;
  const root = resolveRoot(positional[0]);

  switch (command) {
    case 'version':
    case '--version':
    case '-v':
      process.stdout.write(json ? `${JSON.stringify({ version: VERSION, schemaVersion: SCHEMA_VERSION })}\n` : `${VERSION}\n`);
      return 0;

    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(USAGE);
      return 0;

    case 'init': {
      const db = GraphDb.open({ root, local });
      db.setMeta('root', root);
      db.setMeta('created_at', String(Date.now()));
      const info = { ...db.info };
      db.close();
      process.stdout.write(
        json ? `${JSON.stringify(info)}\n` : `initialised ${info.path}\n  repo ${info.repo}\n  schema v${info.schemaVersion}\n`,
      );
      return 0;
    }

    case 'doctor': {
      const report = await doctor(root, local);
      if (json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        for (const check of report.checks) {
          process.stdout.write(`${check.ok ? 'ok  ' : 'FAIL'}  ${check.name}${check.detail ? `  — ${check.detail}` : ''}\n`);
        }
      }
      return report.ok ? 0 : 1;
    }

    case 'index': {
      const { index } = await import('@saguri/indexer');
      const db = GraphDb.open({ root, local });
      try {
        const quiet = json || flags.get('quiet') === true;
        const registry = buildRegistry();
        const report = await index({
          root,
          db,
          registry,
          full: flags.get('full') === true,
          ...(quiet
            ? {}
            : {
                onProgress: (done, total) => {
                  if (done % 250 === 0 || done === total) {
                    process.stderr.write(`\r  ${done}/${total} files`);
                  }
                },
              }),
        });
        if (!quiet) process.stderr.write('\r\x1b[K');

        // Resolution is a separate phase with its own incrementality: only the
        // changed files and their dependents are relinked, never the whole repo.
        const { resolve: resolveRefs } = await import('@saguri/resolve');
        const changed = report.parsed > 0 || report.removed > 0;
        // An incremental run that reparsed and removed nothing has nothing to
        // relink -- every dirty file was either untouched or filtered out
        // (generated/vendored, per isGenerated). Passing no `files` here would
        // fall through to resolveRefs' full-repo scope (its documented meaning
        // for "no scoping info given," used intentionally by cold/`--full`
        // builds), turning a no-op edit into a full O(repo) resolve. Skip the
        // phase entirely instead -- the previous run's edges are still correct.
        const noOpRun = report.unchanged > 0 && !changed && !flags.get('full');
        const resolution = flags.get('no-resolve') === true || noOpRun
          ? null
          : resolveRefs({
              db,
              // Languages a pack ships together may resolve into each other;
              // unrelated languages that share a name may not.
              interop: registry.languageInterop(),
              // A call on `Math` or `$` is external, and the packs already say
              // which names those are.
              globals: registry.runtimeGlobals(),
              builtins: registry.languageVocabulary(),
              // composer.json's psr-4 map and tsconfig's path aliases: what the
              // repository has already written down about its own layout.
              moduleMap: await registry.moduleMap(root),
              ...(report.unchanged > 0 && changed && !flags.get('full')
                ? { files: report.changedPaths }
                : {}),
              ...(quiet ? {} : { onProgress: (phase) => process.stderr.write(`\r\x1b[K  resolving: ${phase}`) }),
            });
        if (!quiet) process.stderr.write('\r\x1b[K');

        // Framework passes run last, against the resolved graph. They never
        // touch an AST: the language pack already stored literal call
        // arguments on each reference.
        const passes: { id: string; entities: number; edges: number; notes?: string[] }[] = [];
        if (flags.get('no-passes') !== true) {
          for (const pack of registry.packs()) {
            for (const pass of pack.passes ?? []) {
              if (!quiet) process.stderr.write(`\r\x1b[K  pass: ${pass.id}`);
              const outcome = await (pass.run as (c: unknown) => Promise<{ entities: number; edges: number; notes?: string[] }>)({ db, root });
              passes.push({ id: pass.id, ...outcome });
            }
          }
          if (!quiet) process.stderr.write('\r\x1b[K');
        }

        const { reindexSearch, unresolvedBreakdown } = await import('@saguri/query');
        const indexed = reindexSearch(db);

        // A raw "unresolved" count reads as failure when most of it is the
        // standard library, which no resolver could ever find. Splitting it
        // keeps the number honest in both directions.
        const unresolved = resolution ? unresolvedBreakdown(db, registry.vocabularyByLanguage()) : null;

        if (json) {
          process.stdout.write(
            `${JSON.stringify({ ...report, resolution, unresolved, passes, searchIndexed: indexed }, null, 2)}\n`,
          );
        } else {
          process.stdout.write(
            `indexed ${report.parsed} files in ${report.seconds.toFixed(2)}s` +
              ` (${report.unchanged} unchanged, ${report.removed} removed)\n` +
              `  ${report.stats.symbols} symbols, ${report.stats.scopes} scopes,` +
              ` ${report.stats.bindings} bindings, ${report.stats.refs} refs\n`,
          );
          // Truncation and failures are always reported: an agent that does not
          // know its index is partial will reason wrongly about the result.
          if (report.truncated) process.stdout.write('  warning: file discovery hit its limit\n');
          if (report.withSyntaxErrors > 0) {
            process.stdout.write(`  ${report.withSyntaxErrors} files had syntax errors (indexed partially)\n`);
          }
          if (report.stats.duplicateQnames > 0) {
            process.stdout.write(`  ${report.stats.duplicateQnames} duplicate qualified names disambiguated\n`);
          }
          if (report.failed.length > 0) {
            process.stdout.write(`  ${report.failed.length} files failed:\n`);
            for (const f of report.failed.slice(0, 5)) process.stdout.write(`    ${f.path}: ${f.error}\n`);
            if (report.failed.length > 5) process.stdout.write(`    ... and ${report.failed.length - 5} more\n`);
          }
          for (const pass of passes) {
            process.stdout.write(
              `${pass.id}: ${pass.entities} entities, ${pass.edges} edges` +
                (pass.notes?.length ? ` (${pass.notes.length} unresolved)` : '') + '\n',
            );
          }
          if (resolution) {
            const pct = resolution.refsConsidered > 0
              ? ((resolution.resolved / resolution.refsConsidered) * 100).toFixed(1)
              : '0.0';
            process.stdout.write(
              `resolved ${resolution.resolved}/${resolution.refsConsidered} refs (${pct}%)` +
                ` into ${resolution.edges} edges in ${resolution.seconds.toFixed(2)}s\n` +
                `  ${resolution.unresolved} unresolved, ${resolution.ambiguous} ambiguous` +
                  ` (a candidate list, not an answer)\n`,
            );
            const prov = report.provenance;
            if (prov.third_party + prov.platform + prov.generated > 0) {
              process.stderr.write(
                `  ${prov.first_party} files are this repository's own; ` +
                  `${prov.platform} platform, ${prov.third_party} vendored, ${prov.generated} generated\n`,
              );
            }
            if (report.generated.length > 0) {
              process.stderr.write(
                `  ${report.generated.length} machine-generated files recorded but not parsed` +
                  ` (${report.generated.slice(0, 3).join(', ')}${report.generated.length > 3 ? ', …' : ''})\n`,
              );
            }
            if (report.extractorsChanged && report.parsed > 0) {
              process.stderr.write('  (reparsed everything: the extractors changed since this index was built)\n');
            }
            if (unresolved && unresolved.total > 0) {
              process.stdout.write(
                `  of ${unresolved.total} unresolved refs: ${unresolved.builtin} language builtins,` +
                  ` ${unresolved.global} runtime/external, ${unresolved.dependency} into dependencies,` +
                  ` ${unresolved.undeclared} declared nowhere here, ${unresolved.unknown} unknown\n`,
              );
            }
          }
        }
        return report.failed.length > 0 ? 1 : 0;
      } finally {
        db.close();
      }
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
        const stop = () => { handle.stop(); db.close(); resolve(); };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
      });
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
      const tools = buildTools(buildRegistry());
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
      const tool = toolsByName(buildTools(buildRegistry())).get(command);
      if (!tool) {
        process.stderr.write(`unknown command "${command}"\n\n${USAGE}`);
        return 2;
      }

      const { toolArgs, help } = await import('./tools.ts');
      if (flags.get('help') === true || flags.get('h') === true) {
        process.stdout.write(help(tool));
        return 0;
      }

      const repo = flags.get('repo');
      const db = openIndexed(resolveRoot(typeof repo === 'string' ? repo : undefined), local);
      try {
        const result = tool.run(db, toolArgs(tool, positional, flags));
        process.stdout.write(`${JSON.stringify(result, null, json ? undefined : 2)}\n`);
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
function openIndexed(root: string, local: boolean): GraphDb {
  try {
    return GraphDb.open({ root, local, readonly: true });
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

  checks.push({ name: 'runtime', ok: true, detail: `node ${process.versions.node}` });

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
