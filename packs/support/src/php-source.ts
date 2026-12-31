import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConstantFolder, Literal } from './facts.ts';

/**
 * PHP-source helpers for framework packs built on PHP (WordPress).
 *
 * They read PHP syntax -- `$this`, `static::`, `foreach`, `new`, string
 * concatenation -- so they live apart from the framework-neutral `facts.ts`
 * that every framework pack shares. A pack for another language never imports
 * this module.
 */

/**
 * `static::get_tag()`, `self::get_tag()` or `$this->get_tag()` as a name: one
 * string per class the call can run in, when that class's nearest definition
 * of the method returns a single string literal and nothing else.
 *
 * The base-class idiom: `add_shortcode( static::get_tag(), ... )` or
 * `register_post_type( static::get_slug(), ... )` in an abstract class, each
 * subclass supplying the name. Without this every subclass registers nothing
 * the index can name. `self::` stays in the class it is written in; the
 * late-bound forms reach every descendant, at 0.9: the runtime class decides.
 */
export function lateBoundStrings(
  raw: { prepare(sql: string): any },
  root: string,
  ownerId: string,
  arg: Literal | undefined,
): { value: string; classQname: string; confidence: number }[] {
  if (arg?.kind !== 'expr' || typeof arg.value !== 'string') return [];
  const match = /^(static|self|\$this)\s*(?:::|->)\s*([A-Za-z_]\w*)\s*\(\s*\)$/.exec(arg.value.trim());
  if (!match) return [];
  const [, receiver, method] = match as unknown as [string, string, string];
  const owner = raw
    .prepare("SELECT qname, name FROM symbols WHERE id = ? AND kind IN ('method','function')")
    .get(ownerId) as { qname: string; name: string } | undefined;
  if (!owner || !owner.qname.endsWith(`::${owner.name}`)) return [];
  const ownerClass = owner.qname.slice(0, -owner.name.length - 2);
  const classes = (
    receiver === 'self'
      ? raw
          .prepare("SELECT id, qname FROM symbols WHERE qname = ? AND kind IN ('class','trait','enum')")
          .all(ownerClass)
      : raw
          .prepare(
            `WITH RECURSIVE down(id, depth) AS (
        SELECT id, 0 FROM symbols WHERE qname = ? AND kind IN ('class','trait','enum')
        UNION SELECT e.src, down.depth + 1 FROM down JOIN edges e ON e.dst = down.id AND e.type = 'extends' AND e.confidence >= 0.5 WHERE down.depth < 8)
      SELECT DISTINCT s.id, s.qname FROM down JOIN symbols s ON s.id = down.id`,
          )
          .all(ownerClass)
  ) as { id: string; qname: string }[];
  const nearest =
    raw.prepare(`WITH RECURSIVE up(id, depth) AS (SELECT ?, 0 UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type = 'extends' AND e.confidence >= 0.5 WHERE up.depth < 8)
    SELECT m.id, m.inline_source source, m.line_start, m.line_end, f.path FROM up JOIN symbols c ON c.id = up.id JOIN symbols m ON m.qname = c.qname || '::' || ? AND m.kind = 'method'
      JOIN files f ON f.id = m.file_id ORDER BY up.depth LIMIT 1`);
  const confidence = receiver === 'self' ? 1 : 0.9;
  const out: { value: string; classQname: string; confidence: number }[] = [];
  for (const cls of classes) {
    const found = nearest.get(cls.id, method) as
      | { source: string | null; line_start: number; line_end: number; path: string }
      | undefined;
    if (!found) continue;
    let source = found.source;
    if (!source) {
      try {
        source = readFileSync(join(root, found.path), 'utf8')
          .split('\n')
          .slice(found.line_start - 1, found.line_end)
          .join('\n');
      } catch {
        continue;
      }
    }
    const value = singleReturnedString(source);
    if (value !== null) out.push({ value, classQname: cls.qname, confidence });
  }
  return out;
}

/** The string a body returns when its only statement is `return '<literal>';`. */
function singleReturnedString(source: string): string | null {
  const body = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*/g, '');
  const open = body.indexOf('{'),
    close = body.lastIndexOf('}');
  if (open < 0 || close <= open) return null;
  const match = /^\s*return\s+(['"])([^'"\\$]*)\1\s*;\s*$/.exec(body.slice(open + 1, close));
  return match ? match[2]! : null;
}

type Reader = { prepare(sql: string): any };

/** The indexed class a written name means, when only one can be meant. */
function classNamed(raw: Reader, written: string): string | null {
  const name = written.replace(/^\\+/, '');
  const rows = raw
    .prepare("SELECT qname FROM symbols WHERE name = ? AND kind IN ('class','enum')")
    .all(name.split('\\').pop()!) as { qname: string }[];
  const exact = rows.find((r) => r.qname === name || r.qname.endsWith(`\\${name}`));
  return exact?.qname ?? (rows.length === 1 ? rows[0]!.qname : null);
}

interface Owner {
  qname: string;
  name: string;
  doc: string | null;
  signature: string | null;
  line_start: number;
  line_end: number;
  path: string;
}

/** The classes a variable can hold in the function around it: what declares it, and what it is assigned. */
function classesOfVariable(raw: Reader, root: string, owner: Owner, name: string): string[] {
  let body: string;
  try {
    body = readFileSync(join(root, owner.path), 'utf8')
      .split('\n')
      .slice(owner.line_start - 1, owner.line_end)
      .join('\n');
  } catch {
    return [];
  }
  const out = new Set<string>();
  // A parameter: its declared type, or the `@param` tag that names it.
  const declared =
    new RegExp(`(\\\\?[A-Za-z_][\\w\\\\]*)\\s+&?\\$${name}\\b`).exec(
      owner.signature ?? body.split('{')[0] ?? '',
    )?.[1] ?? new RegExp(`@param\\s+\\\\?([A-Za-z_][\\w\\\\]*)\\s+\\$${name}\\b`).exec(owner.doc ?? '')?.[1];
  if (
    declared &&
    !/^(?:array|string|int|float|bool|mixed|callable|object|iterable|self|static|null)$/i.test(declared)
  ) {
    const q = classNamed(raw, declared);
    if (q) out.add(q);
  }
  const assigned = new RegExp(
    `\\$${name}\\s*=\\s*(?:new\\s+\\\\?([A-Za-z_][\\w\\\\]*)|\\\\?([A-Za-z_][\\w\\\\]*)::(?:get_instance|instance|getInstance)\\s*\\()`,
    'g',
  );
  for (const match of body.matchAll(assigned)) {
    const q = classNamed(raw, match[1] ?? match[2]!);
    if (q) out.add(q);
  }
  return [...out];
}

/**
 * The classes an object argument can hold, by the qualified class names in
 * the index: `$admin` assigned `new Admin( ... )` in the same method (each
 * branch's class when several assign it), `Emitter::get_instance()` or
 * `Emitter::instance()`, `new Emitter()`, or a class name as a string.
 * Empty when none of those says.
 */
export function classesOf(raw: Reader, root: string, ownerId: string, arg: Literal | undefined): string[] {
  if (!arg) return [];
  const text = String(arg.value ?? arg.raw ?? '').trim();
  const direct =
    /^(?:new\s+)?\\?([A-Za-z_][\w\\]*)\s*(?:::\s*(?:get_instance|instance|getInstance)\s*\(\s*\)|\(.*\))?$/s.exec(
      text,
    );
  if (arg.kind === 'string') {
    const q = classNamed(raw, text);
    return q ? [q] : [];
  }
  if (direct && !text.startsWith('$') && (text.startsWith('new') || text.includes('::'))) {
    const q = classNamed(raw, direct[1]!);
    return q ? [q] : [];
  }
  const variable = /^\$(\w+)$/.exec(text);
  if (!variable) return [];
  const owner = raw
    .prepare(
      'SELECT s.qname, s.name, s.doc, s.signature, s.line_start, s.line_end, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?',
    )
    .get(ownerId) as Owner | undefined;
  if (!owner) return [];
  // `$this` is the class the method is written in.
  if (variable[1] === 'this')
    return owner.qname.endsWith(`::${owner.name}`) ? [owner.qname.slice(0, -owner.name.length - 2)] : [];
  return classesOfVariable(raw, root, owner, variable[1]!);
}

/**
 * A local variable's string value when the method assigns it once from string
 * literals and other such locals joined with `.`:
 * `$version = '1'; $namespace = 'acme/v' . $version;` gives `acme/v1`. Null
 * when it is assigned more than once, or from anything else.
 */
export function localString(
  raw: { prepare(sql: string): any },
  root: string,
  ownerId: string,
  variable: string,
  depth = 0,
): string | null {
  const written = depth > 4 ? null : localAssignment(raw, root, ownerId, variable);
  if (written === null) return null;
  let value = '';
  for (const piece of written.split(/\s*\.\s*(?=(?:[^'"]*['"][^'"]*['"])*[^'"]*$)/)) {
    const quoted = /^(['"])([^'"\\$]*)\1$/.exec(piece.trim());
    if (quoted) {
      value += quoted[2];
      continue;
    }
    const nested = localString(raw, root, ownerId, piece.trim(), depth + 1);
    if (nested === null) return null;
    value += nested;
  }
  return value;
}

/** The written text a local variable is assigned, or null when the method assigns it more than once or never. */
export function localAssignment(
  raw: { prepare(sql: string): any },
  root: string,
  ownerId: string,
  variable: string,
): string | null {
  if (!/^\$\w+$/.test(variable)) return null;
  const owner = raw
    .prepare(
      'SELECT s.line_start, s.line_end, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?',
    )
    .get(ownerId) as { line_start: number; line_end: number; path: string } | undefined;
  if (!owner) return null;
  let body: string;
  try {
    body = readFileSync(join(root, owner.path), 'utf8')
      .split('\n')
      .slice(owner.line_start - 1, owner.line_end)
      .join('\n');
  } catch {
    return null;
  }
  const name = variable.slice(1);
  const assignments = [
    ...body.matchAll(
      new RegExp(
        `\\$${name}\\s*(\\.?=)(?!=)\\s*((?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^;"'])+);`,
        'gs',
      ),
    ),
  ];
  if (assignments.length !== 1 || assignments[0]![1] !== '=') return null;
  // A `)` that closes nothing means this is a parameter's default or a condition, not a statement.
  let open = 0;
  for (const [mark] of assignments[0]![2]!.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[()]/gs))
    if (mark === '(') open++;
    else if (mark === ')' && --open < 0) return null;
  return assignments[0]![2]!;
}

/** The string a method returns when its body is a single `return '<literal>';`. */
export function methodReturnsString(
  raw: { prepare(sql: string): any },
  root: string,
  methodId: string,
): string | null {
  const row = raw
    .prepare(
      'SELECT s.inline_source source, s.line_start, s.line_end, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?',
    )
    .get(methodId) as
    | { source: string | null; line_start: number; line_end: number; path: string }
    | undefined;
  if (!row) return null;
  let source = row.source;
  if (!source) {
    try {
      source = readFileSync(join(root, row.path), 'utf8')
        .split('\n')
        .slice(row.line_start - 1, row.line_end)
        .join('\n');
    } catch {
      return null;
    }
  }
  return singleReturnedString(source);
}

/** The nearest declaration of `method` in a class or up its extends chain. */
export function nearestMethod(
  raw: { prepare(sql: string): any },
  classQname: string,
  method: string,
): string | null {
  const row = raw
    .prepare(
      `WITH RECURSIVE up(id, depth) AS (SELECT id, 0 FROM symbols WHERE qname = ? AND kind IN ('class','trait','enum')
      UNION SELECT e.dst, up.depth + 1 FROM up JOIN edges e ON e.src = up.id AND e.type = 'extends' AND e.confidence >= 0.5 WHERE up.depth < 8)
    SELECT m.id FROM up JOIN symbols c ON c.id = up.id JOIN symbols m ON m.qname = c.qname || '::' || ? AND m.kind = 'method' ORDER BY up.depth LIMIT 1`,
    )
    .get(classQname, method) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * `[ $this, 'm' ]` stored under `key` in the body of `ownerId`, whether as
 * `'key' => [ $this, 'm' ]` or `$args['key'] = [ $this, 'm' ]` before the
 * array is passed on. The method name, or null.
 */
export function thisCallbackUnder(
  raw: { prepare(sql: string): any },
  root: string,
  ownerId: string,
  key: string,
): string | null {
  const owner = raw
    .prepare(
      'SELECT s.inline_source source, s.line_start, s.line_end, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?',
    )
    .get(ownerId) as
    | { source: string | null; line_start: number; line_end: number; path: string }
    | undefined;
  if (!owner) return null;
  let source = owner.source;
  if (!source) {
    try {
      source = readFileSync(join(root, owner.path), 'utf8')
        .split('\n')
        .slice(owner.line_start - 1, owner.line_end)
        .join('\n');
    } catch {
      return null;
    }
  }
  const quoted = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(
    `(?:\\[\\s*['"]${quoted}['"]\\s*\\]\\s*=|['"]${quoted}['"]\\s*=>)\\s*(?:\\[|array\\s*\\()\\s*\\$this\\s*,\\s*['"]([A-Za-z_]\\w*)['"]`,
  ).exec(source);
  return match ? match[1]! : null;
}

/**
 * `foreach ( $this->get_fields() as $name => $field ) { add_settings_field( $name, ... ) }`:
 * the keys `$name` takes, read from the array the method returns (recorded as
 * `returnsKeys` on its symbol) and folded to strings. The method is looked up
 * from the class `ownerId` is declared in. Empty when any part is unknown.
 */
export function loopKeysOf(
  raw: { prepare(sql: string): any },
  root: string,
  ownerId: string,
  arg: Literal | undefined,
  folder: ConstantFolder,
): string[] {
  if (arg?.kind !== 'expr' || typeof arg.value !== 'string' || !/^\$\w+$/.test(arg.value)) return [];
  const keys = loopedMethod(raw, root, ownerId, `\\${arg.value}\\s*=>`)?.returnsKeys as Literal[] | undefined;
  if (!Array.isArray(keys)) return [];
  return folder
    .fold(keys)
    .flatMap((key) => (key?.kind === 'string' && typeof key.value === 'string' ? [key.value] : []));
}

/** `foreach ( $this->routes() as $route )`: the rows `$route` takes, from the list the method returns. */
export function loopRowsOf(
  raw: { prepare(sql: string): any },
  root: string,
  ownerId: string,
  variable: string,
): Literal[] {
  return loopedMethod(raw, root, ownerId, `\\${variable}\\s*\\)`)?.returnsRows ?? [];
}

/** What the index recorded on the method a `foreach` in `ownerId` loops over, when the loop binds `binding`. */
function loopedMethod(
  raw: { prepare(sql: string): any },
  root: string,
  ownerId: string,
  binding: string,
): Record<string, any> | null {
  const owner = raw
    .prepare(
      'SELECT s.qname, s.name, s.inline_source source, s.line_start, s.line_end, f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?',
    )
    .get(ownerId) as
    | {
        qname: string;
        name: string;
        source: string | null;
        line_start: number;
        line_end: number;
        path: string;
      }
    | undefined;
  if (!owner || !owner.qname.endsWith(`::${owner.name}`)) return null;
  let source = owner.source;
  if (!source) {
    try {
      source = readFileSync(join(root, owner.path), 'utf8')
        .split('\n')
        .slice(owner.line_start - 1, owner.line_end)
        .join('\n');
    } catch {
      return null;
    }
  }
  const loop = new RegExp(
    `foreach\\s*\\(\\s*(?:\\$this->|self::|static::)([A-Za-z_]\\w*)\\(\\s*\\)\\s+as\\s+${binding}`,
  ).exec(source);
  if (!loop) return null;
  const method = nearestMethod(raw, owner.qname.slice(0, -owner.name.length - 2), loop[1]!);
  const meta = method
    ? (raw.prepare('SELECT meta FROM symbols WHERE id = ?').get(method) as { meta: string } | undefined)
    : undefined;
  return meta ? JSON.parse(meta.meta) : null;
}
