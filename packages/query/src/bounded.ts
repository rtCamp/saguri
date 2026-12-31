export interface Bounded<T> {
  items: T[];
  truncated: boolean;
  total: number;
}

const DEFAULT_LIMIT = 25;

const MAX_LIMIT = 200;

export function clamp(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)));
}

export function bounded<T>(rows: T[], limit: number, total: number): Bounded<T> {
  return { items: rows.slice(0, limit), truncated: total > limit, total };
}
