import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';

import { MIGRATIONS, SCHEMA_VERSION } from './schema.ts';
import { repoId } from './ids.ts';

export interface OpenOptions {
  /** Repository root. Defaults to cwd. */
  root?: string;
  /** Store inside the repo at `.codegraph/graph.sqlite` instead of `~/.codegraph/<id>/`. */
  local?: boolean;
  /** Explicit database path, overriding both defaults. `:memory:` is honoured. */
  path?: string;
  readonly?: boolean;
}

export interface GraphDbInfo {
  root: string;
  repo: string;
  path: string;
  schemaVersion: number;
}

/**
 * The database handle. Owns migrations and pragmas; knows nothing about
 * languages, frameworks, or query semantics.
 */
export class GraphDb {
  readonly db: Database;
  readonly info: GraphDbInfo;

  private constructor(db: Database, info: GraphDbInfo) {
    this.db = db;
    this.info = info;
  }

  static open(options: OpenOptions = {}): GraphDb {
    const root = resolve(options.root ?? process.cwd());
    const repo = repoId(root);
    const path = options.path ?? GraphDb.defaultPath(root, repo, options.local ?? false);

    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });

    const db = new Database(path, options.readonly ? { readonly: true } : { create: true });

    // WAL lets the MCP server, the visualizer, and the CLI read while an index
    // writes. NORMAL is the right durability tradeoff for a derived artifact:
    // the worst case is re-indexing, not data loss.
    if (!options.readonly) {
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = NORMAL');
      db.exec('PRAGMA busy_timeout = 5000');
    }
    db.exec('PRAGMA foreign_keys = ON');

    const handle = new GraphDb(db, { root, repo, path, schemaVersion: SCHEMA_VERSION });
    if (!options.readonly) handle.migrate();
    return handle;
  }

  /** `~/.codegraph/<repo>/graph.sqlite`, or `<root>/.codegraph/graph.sqlite` when local. */
  static defaultPath(root: string, repo: string, local: boolean): string {
    return local
      ? join(root, '.codegraph', 'graph.sqlite')
      : join(process.env.CODEGRAPH_DATA_DIR ?? join(homedir(), '.codegraph'), repo, 'graph.sqlite');
  }

  /**
   * Apply pending migrations. Append-only: a shipped migration is never edited,
   * so this is a forward scan with no down-migrations.
   */
  migrate(): void {
    const current = this.userVersion();
    if (current === SCHEMA_VERSION) return;
    if (current > SCHEMA_VERSION) {
      throw new Error(
        `database at ${this.info.path} has schema version ${current}, but this build only knows ${SCHEMA_VERSION}. Upgrade codegraph or delete the index.`,
      );
    }

    this.db.transaction(() => {
      for (const migration of MIGRATIONS) {
        if (migration.version <= current) continue;
        this.db.exec(migration.sql);
        // PRAGMA does not accept bound parameters.
        this.db.exec(`PRAGMA user_version = ${migration.version}`);
      }
    })();
  }

  userVersion(): number {
    const row = this.db.query<{ user_version: number }, []>('PRAGMA user_version').get();
    return row?.user_version ?? 0;
  }

  getMeta(key: string): string | null {
    const row = this.db
      .query<{ value: string }, [string]>('SELECT value FROM meta WHERE key = ?')
      .get(key);
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
  }

  /** Wrap work in a single immediate transaction. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  close(): void {
    this.db.close();
  }
}

export function resolveRoot(input?: string): string {
  if (!input) return process.cwd();
  return isAbsolute(input) ? input : resolve(process.cwd(), input);
}
