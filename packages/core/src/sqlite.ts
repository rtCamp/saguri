import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export class Statement<Row = unknown, Params extends SQLInputValue[] = SQLInputValue[]> {
  readonly raw: ReturnType<DatabaseSync['prepare']>;
  constructor(raw: ReturnType<DatabaseSync['prepare']>) { this.raw = raw; }
  get(...params: Params): Row | null { const row = this.raw.get(...params); return row === undefined ? null : { ...row } as Row; }
  all(...params: Params): Row[] { return this.raw.all(...params).map((row) => ({ ...row })) as Row[]; }
  run(...params: Params) { return this.raw.run(...params); }
}

export class Database {
  readonly raw: DatabaseSync;
  constructor(path: string, options: { readonly?: boolean; create?: boolean } = {}) {
    this.raw = new DatabaseSync(path, { readOnly: options.readonly ?? false });
  }
  exec(sql: string): void { this.raw.exec(sql); }
  query<Row = unknown, Params extends SQLInputValue[] = SQLInputValue[]>(sql: string): Statement<Row, Params> {
    return new Statement<Row, Params>(this.raw.prepare(sql));
  }
  prepare(sql: string): Statement { return this.query(sql); }
  run(sql: string, params: SQLInputValue[] = []) { return this.raw.prepare(sql).run(...params); }
  transaction<T>(fn: () => T): () => T {
    return () => {
      this.exec('BEGIN IMMEDIATE');
      try { const result = fn(); this.exec('COMMIT'); return result; }
      catch (error) { this.exec('ROLLBACK'); throw error; }
    };
  }
  close(): void { this.raw.close(); }
}
