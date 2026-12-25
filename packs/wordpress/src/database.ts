import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Call, Facts } from '../../support/src/facts.ts';
import { bodyOf, nearestMethod } from '../../support/src/php-source.ts';

/** `$wpdb` methods whose first argument is a table; every other one takes SQL. */
const TABLE_METHODS = new Set(['insert', 'replace', 'update', 'delete']);
export const DATABASE_CALLS = [...TABLE_METHODS, 'get_results', 'get_row', 'get_var', 'get_col', 'query', 'prepare', 'dbDelta'];

const NAME = '`?(?:\\w+`?\\.`?)?([\\w*]+)`?';
const TABLE_AT = new RegExp(`(?<!\\b(?:on|for|key)\\s+)\\b(?:from|join|into|update(?:\\s+(?:low_priority|ignore))*|describe|table(?:\\s+if\\s+(?:not\\s+)?exists)?)\\s+${NAME}(?=((?:\\s+(?:as\\s+)?\\w+)?(?:\\s*,\\s*[\\w\`.*]+(?:\\s+(?:as\\s+)?\\w+)?)*))`, 'gi');
const CHANGES = /^\W*(insert|replace|update|delete|create|alter|drop|truncate)\b/i;

/**
 * The tables a SQL text names. A statement writes the table it changes and
 * reads the others; `*` marks a part that could not be read.
 */
export function sqlTables(sql: string): { name: string; type: 'reads' | 'writes' }[] {
  const out = new Map<string, 'reads' | 'writes'>();
  const plain = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''").replace(/\b(?:extract|trim|substring)\s*\([^()]*\)|\binformation_schema`?\.`?\w+/gi, ' ');
  for (const statement of plain.split(';')) {
    const verb = CHANGES.exec(statement)?.[1]?.toLowerCase();
    const definition = !!verb && /^(?:create|alter|drop|truncate)$/.test(verb);
    let first = true;
    // `INSERT acme_log ...` and `TRUNCATE acme_log` may leave INTO or TABLE out.
    const written = statement.replace(/^(\W*(?:insert|replace)(?:\s+(?:low_priority|delayed|ignore))*)\s+(?!into\b)/i, '$1 into ').replace(/^(\W*truncate)\s+(?!table\b)/i, '$1 table ');
    for (const match of written.matchAll(TABLE_AT)) {
      if (definition && !/^(?:table|from|join)/i.test(match[0])) continue;
      const others = /^(?:from|table)/i.test(match[0]) ? [...match[2]!.matchAll(new RegExp(`,\\s*${NAME}`, 'g'))].map((other) => other[1]!) : [];
      for (const [index, table] of [match[1]!, ...others].entries()) {
        const name = tableName(table);
        const type = verb && first && (index === 0 || verb === 'drop') ? 'writes' : 'reads';
        if (name && out.get(name) !== 'writes') out.set(name, type);
      }
      first = false;
    }
  }
  return [...out].map(([name, type]) => ({ name, type }));
}

/** A table without the site's prefix, which `$wpdb->prefix` and a written `wp_` both stand for. */
function tableName(table: string): string | null {
  const name = table.replace(/^wp_(?=\w)/, '');
  return /^[A-Za-z_]\w*$/.test(name) && !/^(?:select|dual|set|values|where|if)$/i.test(name) ? name : null;
}

/** Links a `$wpdb` or `dbDelta()` call to the tables it reads and writes, following the statement rather than the method. */
export function linkTables(call: Call, facts: Facts, root: string): void {
  if (call.name === 'dbDelta' ? call.receiver !== null : !/(?:^\$|->|::\$|\[['"])wpdb(?:['"]\])?$/.test(call.receiver ?? '')) return;
  let source: string;
  try { source = readFileSync(join(root, call.path), 'utf8'); } catch { return; }
  // Stored offsets count characters from the start of the file.
  const open = source.indexOf('(', source.indexOf(call.name, call.off));
  if (open < 0) return;
  const sql = new Sql(facts, root);
  const [first, ...rest] = split(source, open + 1);
  const text = call.name === 'prepare' ? sql.formatted(first ?? '', rest, call.owner) : sql.text(first ?? '', call.owner);
  const tables = TABLE_METHODS.has(call.name) ? text.split(',').flatMap((table) => { const name = tableName(table.trim().replace(/`/g, '')); return name ? [{ name, type: 'writes' as const }] : []; }) : sqlTables(text);
  for (const table of tables) facts.edge(call.owner, facts.entity('table', table.name), table.type, sql.followed ? 0.9 : 1, { path: call.path, line: call.line });
}

/** Where a string, heredoc or comment that starts here ends; the same position when none does. */
function skip(text: string, at: number): number {
  const char = text[at];
  if (char === "'" || char === '"') {
    let end = at + 1;
    while (end < text.length && text[end] !== char) end += text[end] === '\\' ? 2 : 1;
    return end + 1;
  }
  const heredoc = char === '<' ? /^<<<[ \t]*(['"]?)(\w+)\1\r?\n/.exec(text.slice(at, at + 80)) : null;
  if (heredoc) {
    const close = new RegExp(`\\n[ \\t]*${heredoc[2]}\\b`).exec(text.slice(at + heredoc[0].length - 1));
    return close ? at + heredoc[0].length - 1 + close.index + close[0].length : text.length;
  }
  const line = char === '#' || (char === '/' && text[at + 1] === '/');
  if (!line && !(char === '/' && text[at + 1] === '*')) return at;
  const close = text.indexOf(line ? '\n' : '*/', at + 1);
  return close < 0 ? text.length : close + (line ? 1 : 2);
}

/** The comma separated expressions from a position to the bracket or `;` that ends them. */
function split(text: string, at: number): string[] {
  const out: string[] = [];
  let depth = 0, from = at;
  for (let i = at; i < text.length; i++) {
    const past = skip(text, i);
    if (past > i) { i = past - 1; continue; }
    const char = text[i]!;
    if ('([{'.includes(char)) depth++;
    else if (')]};'.includes(char) && depth-- === 0) { if (text.slice(from, i).trim()) out.push(text.slice(from, i).trim()); return out; }
    else if (char === ',' && depth === 0) { out.push(text.slice(from, i).trim()); from = i + 1; }
  }
  return out;
}

/** Reads PHP expressions as SQL text, `*` for each part whose value is not in the source. */
class Sql {
  /** Whether any part came from a variable, property or method rather than the call itself. */
  followed = false;
  readonly #facts: Facts;
  readonly #root: string;
  constructor(facts: Facts, root: string) { this.#facts = facts; this.#root = root; }

  text(expression: string, owner: string, depth = 0): string {
    if (depth > 6) return '*';
    let out = '';
    const branches: string[] = [];
    for (let i = 0; i < expression.length;) {
      const past = skip(expression, i);
      if (past > i) {
        const written = expression.slice(i, past);
        const body = written[0] === "'" ? written.slice(1, -1) : written[0] === '"' ? written.slice(1, -1) : written.startsWith('<<<') ? written.replace(/^.*\n/, '').replace(/\n?.*$/, '') : '';
        out += written[0] === "'" || /^<<<[ \t]*'/.test(written) ? body : body.replace(/\{(\$[^{}]*)\}|(\$\w+(?:->\w+)?)/g, (_, braced?: string, bare?: string) => this.#value((braced ?? bare)!.trim(), owner, depth));
        i = past;
        continue;
      }
      const rest = expression.slice(i);
      const list = /^(?:\[|array\s*\()/.exec(rest);
      if (list) {
        const items = split(expression, i + list[0].length);
        return out + oneOf(items.map((item) => this.text(item.replace(/^['"][^'"]*['"]\s*=>\s*/, ''), owner, depth + 1)));
      }
      if (rest[0] === '(') { out += this.text(expression.slice(i + 1, matching(expression, i)), owner, depth + 1); i = matching(expression, i) + 1; continue; }
      // `cond ? 'a' : 'b'` or `$x ?? 'b'`: either branch, never the condition.
      if (/^\?(?!->)/.test(rest)) { branches.push(...(rest[1] === '?' ? [out] : [])); out = ''; i += rest[1] === '?' ? 2 : 1; continue; }
      if (rest[0] === ':') { branches.push(out); out = ''; i++; continue; }
      const term = /^\\?\$?\w+(?:(?:->|::)\$?\w+)*/.exec(rest)?.[0];
      if (!term) { i++; continue; }
      i += term.length;
      const call = /^\s*\(/.exec(expression.slice(i));
      if (expression[i] === '[') { out += '*'; i = matching(expression, i) + 1; continue; }
      if (!call) { out += this.#value(term, owner, depth); continue; }
      const args = split(expression, i + call[0].length);
      i = matching(expression, i + call[0].length - 1) + 1;
      out += /(?:^\\?sprintf|->prepare)$/.test(term) ? this.formatted(args[0] ?? '', args.slice(1), owner, depth + 1)
        : /^\\?(?:esc_sql|trim|strval|implode|join)$/.test(term) ? this.text(args.at(-1) ?? '', owner, depth + 1)
        : this.#returned(term, owner, depth);
    }
    return branches.length ? oneOf([...branches, out]) : out;
  }

  /** `prepare()` or `sprintf()`: the format, with the values its `%i` and `%s` name. */
  formatted(format: string, values: string[], owner: string, depth = 0): string {
    let next = 0;
    return this.text(format, owner, depth).replace(/'?%(?:(\d+)\$)?([isdfF])'?/g, (written, position: string | undefined, type: string) => {
      const value = values[position ? Number(position) - 1 : next++];
      return type === 'd' || type.toLowerCase() === 'f' || written.startsWith("'") || !value ? "''" : this.text(value, owner, depth + 1);
    });
  }

  /** `$wpdb->posts`, a constant, a local variable or a property. */
  #value(term: string, owner: string, depth: number): string {
    const table = /(?:^\$|->|::\$)wpdb->(\w+)$/.exec(term)?.[1];
    if (table) return /^(?:base_)?prefix$/.test(table) ? '' : table;
    const variable = /^\$(\w+)$/.exec(term)?.[1];
    if (variable) return this.#assigned(bodyOf(this.#facts.db.db, this.#root, owner) ?? '', `\\$${variable}`, owner, depth) ?? '*';
    const own = this.#classOf(owner);
    const property = /^(?:\$this->|(?:self|static)::\$)(\w+)$/.exec(term)?.[1];
    if (property && own) {
      for (const cls of this.#lineage(own)) {
        const body = bodyOf(this.#facts.db.db, this.#root, cls.id) ?? '';
        const found = this.#assigned(body, `(?:\\$this->|(?:self|static)::\\$)${property}`, cls.id, depth)
          ?? this.#assigned(body, `\\b(?:public|protected|private|var|static)\\s+(?:static\\s+)?(?:\\??\\w+\\s+)?\\$${property}`, cls.id, depth);
        if (found !== null) return found;
      }
      return '*';
    }
    const constant = /^(?:(\\?[\w\\]+)::)?([A-Za-z_]\w*)$/.exec(term);
    if (!constant) return '*';
    this.followed = true;
    const cls = !constant[1] ? null : /^(?:self|static)$/.test(constant[1]) ? own : constant[1].replace(/^\\/, '');
    return this.#facts.constants.value({ kind: 'const', target: cls ? `${cls}::${constant[2]}` : constant[2]! })?? '*';
  }

  /**
   * What a body assigns to a target, `.=` parts added. Statements from
   * several branches are all kept; two different table names are neither.
   */
  #assigned(body: string, target: string, owner: string, depth: number): string | null {
    const values: string[] = [];
    for (const match of body.matchAll(new RegExp(`${target}\\s*(?:\\[[^\\]]*\\]\\s*)?(\\.?=)(?![=>])`, 'g'))) {
      const expression = split(body, match.index + match[0].length)[0];
      if (!expression) continue;
      const text = this.text(expression, owner, depth + 1);
      if (match[1] === '.=' && values.length) values.push(values.pop()! + text); else if (!values.includes(text)) values.push(text);
    }
    // `foreach ( $tables as $table )`: any of them.
    const list = values.length ? null : new RegExp(`\\bas\\s+(?:\\$\\w+\\s*=>\\s*)?${target}\\s*\\)`).exec(body);
    if (list) { const from = body.lastIndexOf('foreach', list.index); values.push(this.text(body.slice(body.indexOf('(', from) + 1, list.index), owner, depth + 1)); }
    if (!values.length) return null;
    this.followed = true;
    // `private $table = '';` filled in by a constructor.
    const filled = values.filter((value) => value.trim());
    return filled.length < 2 ? filled[0] ?? '' : filled.every((value) => /\s/.test(value.trim())) ? filled.join(';') : '*';
  }

  /** What `$this->table()`, `self::table()` or `Acme_Table::name()` returns. */
  #returned(term: string, owner: string, depth: number): string {
    if (/(?:^\$|->|::\$)wpdb->get_blog_prefix$/.test(term)) return '';
    const raw = this.#facts.db.db;
    const written = /^(?:(\$this)->|(\\?\w+)::)?(\w+)$/.exec(term);
    if (!written) return '*';
    const [, self, named, name] = written;
    const cls = self || /^(?:self|static)$/.test(named ?? '') ? this.#classOf(owner) : named ? this.#classNamed(named.replace(/^\\/, '')) : null;
    const target = cls ? nearestMethod(raw, cls, name!) : !self && !named ? this.#facts.lookup(name!) : null;
    const body = target ? bodyOf(raw, this.#root, target) : null;
    if (!body) return '*';
    this.followed = true;
    const values = [...new Set([...body.matchAll(/\breturn\b/g)].map((match) => this.text(split(body, match.index + 6)[0] ?? '', target!, depth + 1)))].filter((value) => value.trim());
    return values.length === 1 || (values.length && values.every((value) => /\s/.test(value.trim()))) ? values.join(';') : '*';
  }

  #classNamed(name: string): string | null {
    const rows = this.#facts.db.db.prepare("SELECT qname FROM symbols WHERE name = ? AND kind IN ('class','trait') ORDER BY qname LIMIT 2").all(name) as { qname: string }[];
    return rows.length === 1 ? rows[0]!.qname : null;
  }

  #classOf(owner: string): string | null {
    const row = this.#facts.db.db.prepare('SELECT qname, name, kind FROM symbols WHERE id = ?').get(owner) as { qname: string; name: string; kind: string } | undefined;
    return !row ? null : row.kind === 'class' || row.kind === 'trait' ? row.qname : row.qname.includes('::') ? row.qname.slice(0, row.qname.indexOf('::')) : null;
  }

  /** A class and what it extends or uses, nearest first. */
  #lineage(cls: string): { id: string }[] {
    return this.#facts.db.db.prepare(`WITH RECURSIVE up(id, depth) AS (SELECT id, 0 FROM symbols WHERE qname = ? AND kind IN ('class','trait')
      UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type IN ('extends','implements') AND e.confidence >= 0.5 WHERE up.depth < 8)
      SELECT id FROM up GROUP BY id ORDER BY MIN(depth), id`).all(cls) as { id: string }[];
  }
}

/** Alternatives as one text: statements one after another, or a list of table names. */
function oneOf(values: string[]): string {
  const given = [...new Set(values)].filter((value) => value.trim());
  return given.join(given.some((value) => /\s/.test(value.trim())) ? ';' : ',');
}

/** The bracket that closes the one at `open`. */
function matching(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const past = skip(text, i);
    if (past > i) { i = past - 1; continue; }
    if ('([{'.includes(text[i]!)) depth++;
    else if (')]}'.includes(text[i]!) && --depth === 0) return i;
  }
  return text.length;
}
