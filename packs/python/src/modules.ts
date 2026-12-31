import type { GraphDb } from '@saguri/core';

/**
 * Each Python function, class and method under its dotted module path, as a
 * symbol alias: `helpdesk/api/ticket.py`'s `bulk_reply` is also
 * `helpdesk.api.ticket.bulk_reply`, and a method `HDTicket.ping` in
 * `hd_ticket/hd_ticket.py` is also `….hd_ticket.hd_ticket.HDTicket.ping`.
 *
 * Python code, and frameworks built on it, name things that way: imports,
 * `frappe.call( 'app.module.fn' )`, `hooks.py` entries, `frappe.enqueue`. The
 * path is relative to the indexed root, which is how an app checkout lays out
 * its package. Stored in `aliases` with kind `symbol`, the language-neutral
 * table shared lookup consults for other names of a symbol.
 */
export function runModuleAliasPass(db: GraphDb): { aliases: number } {
  const raw = db.db;
  raw.run("DELETE FROM aliases WHERE kind = 'symbol' AND json_extract(meta, '$.by') = 'python'");
  const rows = raw
    .prepare(
      `SELECT s.id, s.qname, s.kind, f.path FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE f.lang = 'python' AND s.kind IN ('function','class','method') AND s.qname NOT GLOB '*{*'`,
    )
    .all() as { id: string; qname: string; kind: string; path: string }[];
  const insert = raw.prepare(
    `INSERT OR IGNORE INTO aliases (alias, target, kind, meta) VALUES (?, ?, 'symbol', '{"by":"python"}')`,
  );
  let aliases = 0;
  for (const row of rows) {
    const module = row.path
      .replace(/\.pyi?$/, '')
      .replace(/\/__init__$/, '')
      .split('/')
      .join('.');
    if (!module || !/^[A-Za-z_][\w.]*$/.test(module)) continue;
    insert.run(`${module}.${row.qname}`, row.id);
    aliases++;
  }
  return { aliases };
}
