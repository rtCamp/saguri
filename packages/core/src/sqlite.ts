import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export class Statement<Row = unknown, Params extends SQLInputValue[] = SQLInputValue[]> {
  readonly raw: ReturnType<DatabaseSync['prepare']>;
  constructor(raw: ReturnType<DatabaseSync['prepare']>) {
    this.raw = raw;
  }
  get(...params: Params): Row | null {
    const row = this.raw.get(...params);
    return row === undefined ? null : ({ ...row } as Row);
  }
  all(...params: Params): Row[] {
    return this.raw.all(...params).map((row) => ({ ...row })) as Row[];
  }
  run(...params: Params) {
    return this.raw.run(...params);
  }
}

export class Database {
  readonly raw: DatabaseSync;
  readonly #statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  constructor(path: string, options: { readonly?: boolean; create?: boolean } = {}) {
    this.raw = new DatabaseSync(path, { readOnly: options.readonly ?? false });
  }
  exec(sql: string): void {
    this.raw.exec(sql);
  }
  private statement(sql: string): ReturnType<DatabaseSync['prepare']> {
    const cached = this.#statements.get(sql);
    if (cached) return cached;
    const statement = this.raw.prepare(sql);
    // Bound both SQL retention and native statement allocations. Query/prepare
    // results are fully consumed synchronously; no cursor escapes this adapter.
    if (this.#statements.size >= 128) this.#statements.delete(this.#statements.keys().next().value!);
    this.#statements.set(sql, statement);
    return statement;
  }
  query<Row = unknown, Params extends SQLInputValue[] = SQLInputValue[]>(
    sql: string,
  ): Statement<Row, Params> {
    return new Statement<Row, Params>(this.statement(sql));
  }
  prepare(sql: string): Statement {
    return this.query(sql);
  }
  run(sql: string, params: SQLInputValue[] = []) {
    return this.statement(sql).run(...params);
  }
  transaction<T>(fn: () => T): () => T {
    return () => {
      this.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        this.exec('COMMIT');
        return result;
      } catch (error) {
        this.exec('ROLLBACK');
        throw error;
      }
    };
  }
  async transactionAsync<T>(fn: () => Promise<T>): Promise<T> {
    this.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn();
      this.exec('COMMIT');
      return result;
    } catch (error) {
      this.exec('ROLLBACK');
      throw error;
    }
  }
  close(): void {
    this.#statements.clear();
    this.raw.close();
  }
}
