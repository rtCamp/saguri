import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GraphDb } from '@saguri/core';
import type { Literal } from './facts.ts';

export interface Binding { target_qname: string | null; source_module: string | null; path: string | null }

/** A file whose strings are written in JavaScript syntax. */
export const SCRIPT = /\.(?:js|jsx|mjs|ts|tsx|vue)$/;
const IDENT = /^[A-Za-z_$][\w$]*/;

/**
 * Reads the strings a JavaScript or Python argument can hold.
 *
 * Framework wiring is strings, but apps rarely write them in place: a path is
 * `${API}/items`, a name is a constant from another module. A name with no
 * single readable value gives nothing, never a guess.
 */
export class StringReader {
  protected readonly db: GraphDb;
  protected readonly root: string;
  readonly #sources = new Map<string, string>();
  readonly #constants = new Map<string, Map<string, string | null>>();

  constructor(db: GraphDb, root: string) { this.db = db; this.root = root; }

  /** Every string an argument can be: one, or both branches of a ternary. */
  strings(arg: Literal | undefined, path: string): string[] {
    if (!arg) return [];
    if (arg.kind === 'string') return arg.value ? [String(arg.value)] : [];
    if (arg.kind === 'pattern') {
      // A template with nothing interpolated is a plain string.
      const raw = String(arg.raw ?? '');
      return /[{]/.test(raw) ? this.#read(raw, path, 0) : arg.prefix ? [arg.prefix] : [];
    }
    return arg.kind === 'expr' ? this.#read(String(arg.value), path, 0) : [];
  }

  string(arg: Literal | undefined, path: string): string | null {
    const values = this.strings(arg, path);
    return values.length === 1 ? values[0]! : null;
  }

  /** An expression's text as strings, for text that is not a whole argument. */
  read(text: string, path: string): string[] { return this.#read(text, path, 0); }

  #read(text: string, path: string, depth: number): string[] {
    text = text.trimStart();
    if (depth > 4 || !text) return [];
    const python = path.endsWith('.py');
    const quoted = /^(f?)(["'`])/.exec(text);
    if (quoted) {
      const start = quoted[0].length;
      const end = text.indexOf(quoted[2]!, start);
      if (end < 0) return [];
      let body = text.slice(start, end);
      // Joined to something else, so this is only part of the value.
      if (/^\s*(?:[+%.[]|["'`])/.test(text.slice(end + 1)) || /[\\\n]/.test(body)) return [];
      if (quoted[1] || quoted[2] === '`') {
        body = body.split('?')[0]!;
        let whole = true;
        body = body.replace(python ? /\{([^{}]*)\}/g : /\$\{([^{}]*)\}/g, (_, name: string) => {
          const value = IDENT.exec(name.trim())?.[0] === name.trim() ? this.#constant(name.trim(), path, depth + 1) : null;
          if (value === null) whole = false;
          return value ?? '';
        });
        if (!whole) return [];
      }
      return body ? [body] : [];
    }
    const name = (python ? /^[A-Za-z_][\w.]*/ : IDENT).exec(text)?.[0];
    // The whole value, not the start of `flag ? 'a' : 'b'` or `BASE + '.fn'`.
    if (name && /^[ \t]*(?:$|[;,)#]|as const|\n(?!\s*[?+%.|&]))/.test(text.slice(name.length))) {
      const value = this.#constant(name, path, depth + 1);
      return value === null ? [] : [value];
    }
    // `cond ? 'a' : 'b'`, or `'a'` alone when the other branch is empty.
    if (python) return [];
    const mark = /[^?]\?(?![.?])/.exec(text);
    if (!mark) return [];
    const branches = text.slice(mark.index + 2).split(/\s:\s/).slice(0, 2);
    return branches.length === 2 ? [...new Set(branches.flatMap((branch) => this.#read(branch.trimEnd(), path, depth + 1)))] : [];
  }

  /** The one string a constant holds, followed through imports. */
  #constant(name: string, path: string, depth: number): string | null {
    if (depth > 4) return null;
    const [head, member] = name.split('.') as [string, string?];
    const table = this.#table(path);
    if (!member && table.has(head)) {
      const text = table.get(head)!;
      const values = text === null ? [] : this.#read(text, path, depth);
      return values.length === 1 ? values[0]! : null;
    }
    const from = this.binding(head, path);
    if (!from) return null;
    const { file, constant } = this.declaration(from, head, member, path);
    return file && file !== path && SCRIPT.test(file) === SCRIPT.test(path) ? this.#constant(constant, file, depth + 1) : null;
  }

  /** The file and name an imported constant is declared under. */
  protected declaration(from: Binding, head: string, _member: string | undefined, _path: string): { file: string | null; constant: string } {
    return { file: from.path, constant: from.target_qname ?? head };
  }

  /** Name to value text of each constant in a file; null when two disagree. */
  #table(path: string): Map<string, string | null> {
    const cached = this.#constants.get(path);
    if (cached) return cached;
    const table = new Map<string, string | null>();
    const source = this.source(path);
    const declaration = path.endsWith('.py')
      ? /^([A-Za-z_]\w*)[ \t]*(?::[^=\n]*)?=(?!=)/gm
      : /\b(?:const|let|var)[ \t]+([\w$]+)[ \t]*(?::[^=;\n]*)?=(?![=>])/g;
    for (const match of source.matchAll(declaration)) {
      const at = match.index + match[0].length;
      const text = source.slice(at, at + 400).replace(/^\s*\(\s*(?=["'])/, '').trimStart();
      table.set(match[1]!, table.has(match[1]!) && table.get(match[1]!) !== text ? null : text);
    }
    this.#constants.set(path, table);
    return table;
  }

  source(path: string): string {
    let source = this.#sources.get(path);
    if (source === undefined) {
      try { source = readFileSync(join(this.root, path), 'utf8'); } catch { source = ''; }
      this.#sources.set(path, source);
    }
    return source;
  }

  protected binding(name: string, path: string): Binding | null {
    return (this.db.db.prepare(`SELECT b.target_qname, b.source_module, t.path FROM bindings b JOIN scopes c ON c.id = b.scope_id JOIN files f ON f.id = c.file_id
      LEFT JOIN symbols s ON s.id = b.target_symbol LEFT JOIN files t ON t.id = s.file_id
      WHERE f.path = ? AND b.local_name = ? AND b.kind = 'import' ORDER BY b.scope_id LIMIT 1`).get(path, name) as Binding | undefined) ?? null;
  }
}
