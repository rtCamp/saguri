import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileContentHash, scanSecrets, type GraphDb } from '@saguri/core';
import { getSymbol, lookup } from './symbols.ts';

/** The indexed version of a declaration, refusing stale or external files; secrets redacted. */
function declarationSource(db: GraphDb, symbol: string) {
  const id = lookup(db, symbol);
  if (!id) throw new Error(`no symbol matches "${symbol}"`);
  const detail = getSymbol(db, id)!;
  const root = realpathSync(db.info.root),
    path = realpathSync(resolve(root, detail.path));
  const inside = relative(root, path);
  if (
    inside === '..' ||
    inside.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) ||
    isAbsolute(inside)
  )
    throw new Error('source file is outside the indexed repository');
  const raw = readFileSync(path, 'utf8');
  const file = db.db.prepare('SELECT content_hash FROM files WHERE path=?').get(detail.path) as
    | { content_hash: string }
    | undefined;
  if (!file || fileContentHash(raw) !== file.content_hash)
    throw new Error('source changed since indexing; reindex before requesting excerpts');
  return { id, detail, hash: file.content_hash, source: scanSecrets(raw).source.split('\n') };
}

const OUTLINE_KEY =
  /^\s*(\}\s*)?(return|raise|throw|yield|async\s+def|def|function|class|if|elif|else|for|foreach|while|try|except|catch|finally|switch|with|match)\b|\bawait\s/;
const COMMENT = /^\s*(\/\/|#|\*|\/\*|"""|\'\'\')/;

/**
 * A declaration's body for `show`: whole when it fits the budget, otherwise a
 * map of branch heads, exits, nested definitions and shallow calls/assignments,
 * shallowest first, so one call shows where to read next. Long signatures
 * (parameter docs) are skipped so they neither inflate nor trigger the outline.
 */
export interface SourceOutline {
  id: string;
  lineStart: number;
  lineEnd: number;
  lines: { line: number; text: string }[];
  candidates: number;
  full?: string;
  fullStart?: number;
  signatureEnd?: number;
}
export function sourceOutline(
  db: GraphDb,
  symbol: string,
  options: { maxLines?: number; fullLines?: number; fullChars?: number } = {},
): SourceOutline {
  const { id, detail, source } = declarationSource(db, symbol);
  const maxLines = options.maxLines ?? 45,
    fullLines = options.fullLines ?? 200,
    fullChars = options.fullChars ?? 8000;
  const width = (line: string) => line.match(/^\s*/)![0].replace(/\t/g, '    ').length;
  const end = Math.min(source.length, detail.lineEnd);
  const base = { id, lineStart: detail.lineStart, lineEnd: detail.lineEnd };
  // The body starts after the line that opens it, so multi-line parameters stay out.
  let open = detail.lineStart - 1;
  while (open < end - 1 && !/[:{]\s*(\/\/.*|#.*)?$/.test(source[open]!)) open++;
  const signatureLines = open - detail.lineStart + 2;
  const from = signatureLines > 6 ? open + 1 : detail.lineStart - 1;
  const whole = source.slice(from, end);
  if (whole.length <= fullLines && whole.join('\n').length <= fullChars)
    return {
      ...base,
      lines: [],
      candidates: 0,
      full: whole.join('\n'),
      fullStart: from + 1,
      ...(from > detail.lineStart - 1 ? { signatureEnd: open + 1 } : {}),
    };
  const outer = width(source[detail.lineStart - 1] ?? '');
  const body: number[] = [];
  for (let i = open + 1; i < end; i++) {
    const line = source[i]!;
    if (line.trim() && !COMMENT.test(line) && width(line) > outer) body.push(i);
  }
  if (!body.length) return { ...base, lines: [], candidates: 0 };
  const indent = Math.min(...body.map((i) => width(source[i]!)));
  const unit = Math.min(4, ...body.map((i) => width(source[i]!) - indent).filter((step) => step > 0));
  const ranked = body.flatMap((i) => {
    const line = source[i]!,
      depth = Math.floor((width(line) - indent) / unit);
    if (OUTLINE_KEY.test(line)) return [[depth * 2, i]];
    return depth <= 1 &&
      (/[\w$>]\s*\(/.test(line) || (depth === 0 && /^\s*[$\w.\[\]'"-]+\s*=[^=]/.test(line)))
      ? [[depth * 2 + 1, i]]
      : [];
  }) as [number, number][];
  const kept = ranked
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    .slice(0, maxLines)
    .map(([, i]) => i)
    .sort((a, b) => a - b);
  return {
    ...base,
    lines: kept.map((i) => ({ line: i + 1, text: source[i]!.trimEnd().slice(0, 120) })),
    candidates: ranked.length,
  };
}

const finite = (value: number, min: number, max: number) => {
  if (!Number.isFinite(value) || value < min) throw new Error('source limits must be finite and nonnegative');
  return Math.min(max, Math.floor(value));
};

/** `a|b` as the literal strings to look for. */
function literalTerms(find = ''): string[] {
  const terms = [
    ...new Set(
      find
        .split('|')
        .map((term) => term.trim())
        .filter(Boolean),
    ),
  ];
  if (terms.length > 64 || terms.some((term) => term.length > 128))
    throw new Error('use at most 64 literal search terms of up to 128 characters');
  return terms;
}

/** The lines to read, from zero: the declaration, or the part of it a range names. */
function lineBounds(
  detail: { name: string; lineStart: number; lineEnd: number },
  total: number,
  range: readonly [number, number] | undefined,
): [number, number] {
  let begin = detail.lineStart - 1,
    end = Math.min(total, detail.lineEnd);
  if (range) {
    // An absolute file-line range narrows the declaration; it never widens it.
    const [from, to] = range;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from)
      throw new Error('line range must be <start>-<end> with 1 <= start <= end');
    if (to < detail.lineStart || from > detail.lineEnd)
      throw new Error(
        `line range ${from}-${to} is outside ${detail.name} (${detail.lineStart}-${detail.lineEnd})`,
      );
    begin = Math.max(begin, from - 1);
    end = Math.min(end, to);
  }
  return [begin, end];
}

/** Runs of neighbouring lines, each as one block of source. */
function asWindows(source: readonly string[], selected: readonly number[]) {
  const windows: { lineStart: number; lineEnd: number; source: string }[] = [];
  for (const i of selected) {
    const previous = windows.at(-1);
    if (previous && previous.lineEnd === i) {
      previous.lineEnd = i + 1;
      previous.source += '\n' + source[i];
    } else windows.push({ lineStart: i + 1, lineEnd: i + 1, source: source[i]! });
  }
  return windows;
}

/** Literal-focused, bounded excerpts from the indexed version of a declaration. */
export function sourceExcerpt(
  db: GraphDb,
  symbol: string,
  options: {
    find?: string;
    context?: number;
    lines?: number;
    range?: readonly [number, number];
    budget?: number;
    tail?: boolean;
  } = {},
) {
  const { id, detail, hash, source } = declarationSource(db, symbol);
  const context = finite(options.context ?? 3, 0, 8),
    maxLines = finite(options.lines ?? 60, 1, options.range ? 300 : 160);
  const cap = Math.min(24_000, Math.max(512, finite(options.budget ?? 800, 1, 8000) * 3)) - 350;
  const terms = literalTerms(options.find);
  const [begin, end] = lineBounds(detail, source.length, options.range);
  const matches: number[] = [];
  for (let i = begin; i < end; i++)
    if (!terms.length || terms.some((term) => source[i]!.includes(term))) matches.push(i);
  const wanted = new Set<number>();
  for (const match of matches)
    for (let i = Math.max(begin, match - context); i < Math.min(end, match + context + 1); i++) wanted.add(i);
  const selected: number[] = [];
  let size = 0;
  for (const i of [...wanted].sort((a, b) => (options.tail ? b - a : a - b))) {
    const cost = String(i + 1).length + 3 + source[i]!.length;
    if (selected.length >= maxLines || size + cost > cap) break;
    selected.push(i);
    size += cost;
  }
  selected.sort((a, b) => a - b);
  return {
    id,
    name: detail.name,
    qname: detail.qname,
    path: detail.path,
    lineStart: detail.lineStart,
    lineEnd: detail.lineEnd,
    indexedHash: hash,
    windows: asWindows(source, selected),
    matchedLines: matches.map((i) => i + 1).filter((line) => selected.includes(line - 1)),
    totalMatches: matches.length,
    shownLines: selected.length,
    totalLines: end - begin,
    truncated: selected.length < wanted.size,
    ...(options.range && !options.tail && !terms.length && selected.length < wanted.size
      ? { continueFrom: (selected.at(-1) ?? begin - 1) + 2, continueTo: end }
      : {}),
    excerpt: true,
  };
}
