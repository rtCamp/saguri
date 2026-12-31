import type { GraphDb } from '@saguri/core';
import type { Literal } from './facts.ts';

/**
 * The text of a JavaScript argument: a string, a template, or a `const` holding
 * one, declared around the call or imported from another file. A parameter of
 * the same name hides the constant. A part of a
 * template that is not such a constant reads as `*`. Null when the argument is
 * anything else, such as a function call.
 */
export function scriptString(db: GraphDb, arg: Literal | undefined, scope: number): string | null {
  if (arg?.kind === 'string') return arg.value;
  return read(db, String(arg?.raw ?? arg?.value), scope, 0);
}

function read(db: GraphDb, text: string, scope: number, depth: number): string | null {
  const quoted = /^(['"])([^'"\\]*)\1$/.exec(text);
  if (quoted) return quoted[2]!;
  const template = /^`([^`]*)`$/.exec(text);
  if (template)
    return template[1]!.replace(
      /\$\{([^}]*)\}/g,
      (_, part: string) => read(db, part.trim(), scope, depth) ?? '*',
    );
  // The depth stops two constants that name each other.
  if (!/^[A-Za-z_$][\w$]*$/.test(text) || depth > 4) return null;
  const declared = db.db
    .prepare(
      `WITH RECURSIVE around(id, depth) AS (SELECT ?2, 0 UNION ALL SELECT sc.parent_id, depth + 1 FROM around JOIN scopes sc ON sc.id = around.id WHERE sc.parent_id IS NOT NULL)
    SELECT s.scope_id AS scope, json_extract(s.meta, '$.value') AS value, depth FROM around
      JOIN symbols s ON s.scope_id = around.id AND s.name = ?1
    UNION ALL SELECT s.scope_id, json_extract(s.meta, '$.value'), depth FROM around
      JOIN bindings b ON b.scope_id = around.id AND b.local_name = ?1 LEFT JOIN symbols s ON s.id = b.target_symbol
    ORDER BY depth LIMIT 1`,
    )
    .get(text, scope) as { scope: number; value: string | null } | undefined;
  return declared?.value ? read(db, declared.value, declared.scope, depth + 1) : null;
}
