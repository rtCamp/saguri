import { literal, type Call, type Facts, type Literal } from '../../support/src/facts.ts';
import { localAssignment } from '../../support/src/php-source.ts';

/** `$wpdb` methods that take a table name; the others take SQL. */
export const TABLE_WRITERS = ['insert', 'replace', 'update', 'delete'];

/**
 * PHP code that builds SQL or a table name, as one text: strings joined, with
 * `$wpdb->posts` and local variables filled in. The site's prefix is left out,
 * so a table has one name however it is written. Anything else, such as a
 * method call, reads as `?`.
 */
function sqlText(code: string, owner: string, root: string, facts: Facts, depth = 0): string {
  const fill = (_: string, variable: string, property?: string): string => {
    if (property) return variable !== '$wpdb' ? '?' : /^(?:base_)?prefix$/.test(property) ? '' : property;
    const value = depth < 4 ? localAssignment(facts.db.db, root, owner, variable) : null;
    return value === null ? '?' : sqlText(value, owner, root, facts, depth + 1);
  };
  // A double-quoted string, a single-quoted one, a variable, a joining dot, or anything else.
  // `$wpdb->get_blog_prefix( $id )` is a prefix; any other method's result is unknown.
  return code
    .replace(/\{\$wpdb->get_blog_prefix\([^()]*\)\}/g, '')
    .replace(/\$wpdb->get_blog_prefix\([^()]*\)/g, "''")
    .replace(
      /"((?:[^"\\]|\\.)*)"?|'((?:[^'\\]|\\.)*)'?|(\$\w+)(?:->(\w+)\b(?!\())?|([\s.]+)|[^\s.]/gs,
      (whole, double, single, variable, property, join) =>
        double?.replace(/\{?(\$\w+)(?:->(\w+))?\}?/g, fill) ??
        single ??
        (variable ? fill(whole, variable, property) : join ? '' : '?'),
    );
}

/**
 * The tables a statement names: the ones it changes are written, any other is
 * read. Unknown code after a name is the next clause, unless the name ends in
 * `_` and so goes on: `'FROM items' . $where` names `items`, `'FROM acme_' . $name` nothing.
 */
function sqlTables(sql: string): { name: string; edge: string }[] {
  const deletes = /^delete$/i.test(/\b(?:SELECT|INSERT|REPLACE|UPDATE|DELETE)\b/i.exec(sql)?.[0] ?? '');
  const tables = [
    ...sql
      .replace(/^\s*(?:#|--\s).*/gm, '')
      .matchAll(
        /(?:\b(FROM|JOIN|INTO|TRUNCATE|TABLE(?:\s+IF(?:\s+NOT)?\s+EXISTS)?)|^\s*UPDATE(?:\s+(?:LOW_PRIORITY|IGNORE))*)\s+`?(?!(?:IF|TABLE|LOW_PRIORITY|IGNORE|STATUS|DUAL)\b)(\w+)`?(?![\w.]|(?<=_)\?)/gi,
      ),
  ];
  // `WITH recent AS ( SELECT ... )` names a result, not a table.
  return tables
    .filter(([, , name]) => !new RegExp(`\\b${name}\\s+AS\\s*\\(`, 'i').test(sql))
    .map(([, before = '', name], index) => ({
      name: name!,
      edge: /^(?:FROM|JOIN)$/i.test(before) && !(index === 0 && deletes) ? 'reads' : 'writes',
    }));
}

/** The tables a `$wpdb` call or `dbDelta()` names. */
export function readTables(call: Call, facts: Facts, root: string): void {
  if (call.receiver !== '$wpdb' && (call.name !== 'dbDelta' || call.receiver !== null)) return;
  const read = (arg: Literal | undefined) =>
    literal(arg) ?? sqlText(String(arg?.raw ?? arg?.value ?? '?'), call.owner, root, facts);
  let text = read(call.args[0]);
  if (call.name === 'prepare') {
    // Each placeholder takes the next argument, and `%i` is the one for a table name.
    let next = 1;
    text = text.replace(/%[%dsfFi]/g, (mark) =>
      mark === '%%' ? mark : mark === '%i' ? read(call.args[next++]) : (next++, mark),
    );
  }
  const tables = TABLE_WRITERS.includes(call.name) ? [{ name: text, edge: 'writes' }] : sqlTables(text);
  for (const { name, edge } of tables)
    if (/^\w+$/.test(name))
      facts.edge(call.owner, facts.entity('table', name.replace(/^wp_/, '')), edge, 0.9, {
        path: call.path,
        line: call.line,
      });
}
