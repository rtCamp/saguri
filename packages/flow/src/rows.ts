import type { GraphDb } from '@saguri/core';

export const rows = <T>(db: GraphDb, sql: string) => db.db.prepare(sql).all() as T[];
