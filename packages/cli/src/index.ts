import { GraphDb, SCHEMA_VERSION, resolveRoot } from '@codegraph/core';
import { buildRegistry } from '@codegraph/registry/packs';

export const VERSION = '0.1.0';

const USAGE = `codegraph ${VERSION} — a code knowledge graph for AI coding agents

usage: cg <command> [options]

  init [path]            create the index for a repository
  index [path]           (M1) parse and index a repository
  query <text>           (M4) retrieve against the graph
  mcp [path]             (M4) run the MCP server over stdio
  viz [path]             (M5) serve the visualizer
  install --harness <h>  (M4) wire into claude-code | codex | opencode | cursor
  doctor [path]          verify this installation actually works
  version                print the version

options:
  --local                store the index in <repo>/.codegraph instead of ~/.codegraph
  --json                 machine-readable output
`;

interface Args {
  command: string;
  positional: string[];
  flags: Map<string, string | true>;
}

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
    if (next !== undefined && !next.startsWith('--')) {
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
    super(`"${command}" lands in ${milestone}. Run "cg doctor" to verify the install.`);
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

    case 'index':
      throw new NotImplemented('index', 'M1');
    case 'query':
    case 'mcp':
      throw new NotImplemented(command, 'M4');
    case 'viz':
      throw new NotImplemented('viz', 'M5');
    case 'install':
      throw new NotImplemented('install', 'M4');

    default:
      process.stderr.write(`unknown command "${command}"\n\n${USAGE}`);
      return 2;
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

  checks.push({ name: 'runtime', ok: true, detail: `bun ${Bun.version}` });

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
