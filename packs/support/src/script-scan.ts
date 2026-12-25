/** A bracket pair in JavaScript source. `$` is the `${ }` of a template. */
export interface Bracket { kind: '(' | '[' | '{' | '$'; start: number; end: number; parent: Bracket | null; children: Bracket[] }
export interface Scan {
  /** Every string and template literal outside comments, with its quotes. */
  strings: { start: number; end: number }[];
  /** The innermost bracket around a position. */
  around(at: number): Bracket | null;
  /** The literal a position is inside, if any. */
  stringAt(at: number): { start: number; end: number } | null;
  commented(at: number): boolean;
  /** The text directly inside a bracket, up to a position, with nested brackets emptied. */
  level(bracket: Bracket, until?: number): string;
}

const CLOSES: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/**
 * One pass over JavaScript, TypeScript or JSX that finds literals and the
 * brackets around them. Not a parser: enough to say which object or call a
 * string belongs to. An unmatched quote ends at its line, so JSX text such as
 * `don't` cannot swallow the rest of a file.
 */
export function scan(source: string): Scan {
  const strings: Scan['strings'] = [], comments: { start: number; end: number }[] = [], brackets: Bracket[] = [];
  const roots: Bracket[] = [];
  let current = null as Bracket | null;
  const templates: { start: number; bracket: Bracket }[] = [];
  const open = (kind: Bracket['kind'], start: number) => {
    const bracket: Bracket = { kind, start, end: source.length, parent: current, children: [] };
    (current ? current.children : roots).push(bracket);
    brackets.push(bracket);
    return (current = bracket);
  };
  /** Reads a template from `at`; stops at its end or at the next `${`. */
  const template = (start: number, at: number): number => {
    for (; at < source.length; at++) {
      if (source[at] === '\\') at++;
      else if (source[at] === '`') { strings.push({ start, end: at + 1 }); return at; }
      else if (source[at] === '$' && source[at + 1] === '{') { templates.push({ start, bracket: open('$', at + 1) }); return at + 1; }
    }
    return at;
  };
  for (let at = 0; at < source.length; at++) {
    const char = source[at]!;
    if (char === '/' && (source[at + 1] === '/' || source[at + 1] === '*')) {
      const line = source[at + 1] === '/';
      const close = source.indexOf(line ? '\n' : '*/', at + 2);
      const end = close < 0 ? source.length : close;
      comments.push({ start: at, end });
      at = line ? end : end + 1;
    } else if (char === '/' && /[=(,:;!&|?{}[\n]\s*$|\breturn\s*$/.test(source.slice(Math.max(0, at - 12), at))) {
      const regex = /^\/(?:[^\\/[\n]|\\.|\[(?:[^\\\]\n]|\\.)*\])+\//.exec(source.slice(at, at + 500));
      if (regex) at += regex[0].length - 1;
    } else if (char === '"' || char === "'") {
      let end = at + 1;
      while (end < source.length && source[end] !== char && source[end] !== '\n') end += source[end] === '\\' ? 2 : 1;
      if (source[end] === char) { strings.push({ start: at, end: end + 1 }); at = end; }
    } else if (char === '`') at = template(at, at + 1);
    else if (char === '(' || char === '[' || char === '{') open(char, at);
    else if (CLOSES[char]) {
      const pending = templates.at(-1);
      if (char === '}' && pending && current === pending.bracket) {
        templates.pop();
        current.end = at;
        current = current.parent;
        at = template(pending.start, at + 1);
        continue;
      }
      // A closer that does not match is text; leave the open brackets alone.
      if (current?.kind === CLOSES[char]) { current.end = at; current = current.parent; }
    }
  }
  strings.sort((a, b) => a.start - b.start);
  const holds = (span: { start: number; end: number }, at: number) => span.start < at && at < span.end;
  return {
    strings,
    around(at) {
      let found: Bracket | null = null;
      for (let level = roots; ;) {
        // The last bracket that starts before the position is the only one that can hold it.
        let low = 0, high = level.length;
        while (low < high) { const middle = (low + high) >> 1; if (level[middle]!.start < at) low = middle + 1; else high = middle; }
        const next = level[low - 1];
        if (!next || at > next.end) return found;
        found = next; level = next.children;
      }
    },
    stringAt: (at) => strings.findLast((literal) => holds(literal, at)) ?? null,
    commented: (at) => comments.some((comment) => holds(comment, at)),
    level(bracket, until = bracket.end) {
      let text = source[bracket.start]!, at = bracket.start + 1;
      for (const child of bracket.children) {
        if (child.start >= until) break;
        text += source.slice(at, child.start) + (child.kind === '(' ? '()' : child.kind === '[' ? '[]' : '{}');
        at = Math.min(child.end + 1, until);
      }
      return text + source.slice(at, until) + (until === bracket.end ? source[bracket.end] ?? '' : '');
    },
  };
}
