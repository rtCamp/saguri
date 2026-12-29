import { createHash } from 'node:crypto';
import { isHook, hookText, compactRecords, registrationText, textResult } from './text.ts';
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);

function compactResult(result: any): any {
  const key = Array.isArray(result?.items) ? 'items' : Array.isArray(result?.symbols) ? 'symbols' : null;
  const compacted = key ? { ...result, [key]: compactRecords(result[key]) } : result;
  return Array.isArray(compacted?.registrations)
    ? { ...compacted, registrations: compactRecords(compacted.registrations) }
    : compacted;
}

interface FormatOptions {
  json: boolean;
  compact?: boolean;
  budget?: number;
  cursor?: string;
  body?: boolean;
}

interface Position {
  offset: number;
  /** Where each list inside a single oversized hook got to. */
  parts: Record<string, number>;
}

/** Reads the place a cursor points at, refusing one made for another answer. */
function readCursor(cursor: string | undefined, stamp: string): Position {
  if (!cursor) return { offset: 0, parts: {} };
  try {
    const { stamp: made, offset, ...saved } = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    const parts = saved.parts ?? {};
    const position = (value: unknown) => Number.isInteger(value) && Number(value) >= 0;
    if (
      made !== stamp ||
      !position(offset) ||
      typeof parts !== 'object' ||
      !Object.values(parts).every(position)
    )
      throw new Error();
    return { offset, parts };
  } catch {
    throw new Error('invalid or stale cursor; repeat the query without --cursor');
  }
}

const writeCursor = (stamp: string, position: Position) =>
  Buffer.from(JSON.stringify({ stamp, ...position })).toString('base64url');

function render(result: any, options: FormatOptions): string {
  if (options.json) return JSON.stringify(result);
  return options.compact ? JSON.stringify(compactResult(result)) : textResult(result, options.body === true);
}

/** Characters an answer takes. A hook counts at the longer of its two forms. */
function measure(result: any, item: any, options: FormatOptions): number {
  if (options.json || !isHook(item)) return render(result, options).length;
  return Math.max(
    JSON.stringify(options.compact ? compactResult(result) : result).length,
    textResult(result, options.body === true).length,
  );
}

/** As many items as fit, from `start` on, and where the next page begins. */
function takePage(
  value: any,
  key: string,
  list: any[],
  start: Position,
  cap: number,
  options: FormatOptions,
) {
  const response: any[] = [];
  let next: Position = { offset: start.offset, parts: {} };
  for (let index = start.offset; index < list.length; index++) {
    const item = list[index];
    const size = measure({ ...value, [key]: [...response, item] }, item, options);
    if (Object.keys(start.parts).length || size > cap - 256) {
      const page = !response.length && isHook(item) ? nestedPage(item, start.parts, cap - 320) : null;
      if (page) {
        response.push(page.page);
        next = page.complete ? { offset: index + 1, parts: {} } : { offset: index, parts: page.next };
      }
      break;
    }
    response.push(item);
    next = { offset: index + 1, parts: {} };
  }
  return { response, next };
}

export function formatResult(value: any, options: FormatOptions): { text: string; truncated: boolean } {
  if (options.json && options.compact) throw new Error('use either --json or --compact');
  if (options.budget !== undefined && (!Number.isFinite(options.budget) || options.budget <= 0))
    throw new Error('--budget must be a positive number');
  const cap = Math.min(24_000, Math.max(512, Math.floor(options.budget ?? 3000) * 3));
  if (!options.body && value && !Array.isArray(value) && 'inlineSource' in value)
    value = { ...value, inlineSource: undefined, outline: undefined };
  const stamp = digest(value);
  const start = readCursor(options.cursor, stamp);
  const bare = Array.isArray(value);
  const key = bare || Array.isArray(value?.items) ? 'items' : 'symbols';
  const list: any[] | undefined = bare ? value : value?.[key];
  let result: any = value;
  if (Array.isArray(list)) {
    const rest = bare ? {} : withRegistrations(value, key, list[start.offset], start, cap, options);
    const { response, next } = takePage(bare ? { total: list.length } : rest, key, list, start, cap, options);
    const more = next.offset < list.length;
    result = {
      ...rest,
      [key]: response,
      total: rest.total ?? list.length,
      truncated: more || rest.truncated === true,
      cursor: more ? writeCursor(stamp, next) : null,
    };
    if (!response.length && more)
      result.error = 'An item exceeds the response budget; increase --budget or narrow the query.';
  }
  let text = render(result, options);
  if (text.length > cap) {
    result = {
      truncated: true,
      error: 'Result exceeds the response budget; narrow the query.',
      preview: text.slice(0, Math.max(100, Math.floor(cap / 2))),
    };
    text = JSON.stringify(result);
  }
  return { text: text + '\n', truncated: result?.truncated === true };
}

/**
 * The answer with the registrations that fit. Its first relation must still fit
 * beside them, or the cursor would hand back the same empty page forever.
 */
function withRegistrations(
  value: any,
  key: string,
  first: any,
  start: Position,
  cap: number,
  options: FormatOptions,
): any {
  if (!Array.isArray(value.registrations)) return value;
  const fits = (candidate: any) =>
    first === undefined || measure({ ...candidate, [key]: [first] }, first, options) <= cap - 256;
  const firstPage = start.offset === 0 && !Object.keys(start.parts).length;
  return fitRegistrations(value, options, cap, firstPage, fits);
}

/**
 * Registrations ride along with refs and trace answers, so they must never
 * crowd the relations out: they get at most half the budget, always leave
 * room for the first relation, appear on the first page only (later cursor pages leave the fields out), and say when they were cut.
 */
function fitRegistrations(
  value: any,
  options: FormatOptions,
  cap: number,
  first: boolean,
  fits: (candidate: any) => boolean,
): any {
  const all = value.registrations;
  const total = value.registrationsTotal ?? all.length;
  if (!first) {
    const { registrations: _r, registrationsTotal: _t, registrationsTruncated: _c, ...rest } = value;
    return rest;
  }
  const size = (registrations: any[]) => {
    const probe = { registrations, registrationsTotal: total, registrationsTruncated: true };
    return options.json || options.compact ? JSON.stringify(probe).length : registrationText(probe).length;
  };
  let kept = all.length;
  const page = (count: number) =>
    count === all.length
      ? value
      : { ...value, registrations: all.slice(0, count), registrationsTruncated: true };
  while (kept > 0 && (size(all.slice(0, kept)) > cap / 2 || !fits(page(kept)))) kept--;
  if (fits(page(kept))) return page(kept);
  // Even empty fields would push the first relation out: answer as before.
  const { registrations: _r, registrationsTotal: _t, registrationsTruncated: _c, ...rest } = value;
  return rest;
}

function nestedPage(item: any, positions: Record<string, number>, cap: number) {
  const fields = Object.keys(item).filter((key) => Array.isArray(item[key]));
  if (!fields.length) return null;
  const page: any = { ...item, pages: {} };
  const next: Record<string, number> = {};
  for (const field of fields) {
    const offset = positions[field] ?? 0;
    if (!Number.isInteger(offset) || offset < 0 || offset > item[field].length)
      throw new Error('invalid nested cursor');
    next[field] = offset;
    page[field] = [];
    page.pages[field] = { offset, total: item[field].length, truncated: offset < item[field].length };
  }
  const size = () => Math.max(JSON.stringify(page).length, isHook(page) ? hookText(page).length : 0);
  if (size() > cap) return null;
  let added = 0;
  for (const field of fields) {
    for (let index = next[field]!; index < item[field].length; index++) {
      page[field].push(item[field][index]);
      if (size() > cap) {
        page[field].pop();
        break;
      }
      next[field] = index + 1;
      added++;
    }
    page.pages[field].truncated = next[field]! < item[field].length;
  }
  const complete = fields.every((field) => next[field] === item[field].length);
  return added || complete ? { page, next, complete } : null;
}
