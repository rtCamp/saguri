import type { GraphDb } from '@saguri/core';

const SCRIPT = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;

/**
 * A Vue single-file component as TypeScript: the `<script>` and
 * `<script setup>` bodies kept where they are, everything else (template,
 * style, the tags themselves) turned into spaces. Newlines stay, so every
 * line and offset the extractor records points into the real `.vue` file.
 */
export function vueScript(source: string): string {
  const out = source.replace(/[^\n]/g, ' ').split('');
  for (const match of source.matchAll(SCRIPT)) {
    const start = match.index! + match[0].indexOf('>') + 1;
    const body = match[1]!;
    for (let i = 0; i < body.length; i++) out[start + i] = body[i]!;
  }
  return out.join('');
}

/**
 * Each `.vue` file's symbol under its component name: `EnrichFromWebsite`
 * names `src/components/EnrichFromWebsite.vue`, which is how Vue code, and
 * people, refer to a component. Stored in `aliases` with kind `symbol`, the
 * language-neutral table shared lookup consults for other names of a symbol.
 */
export function runVueComponentPass(db: GraphDb): { aliases: number } {
  const raw = db.db;
  raw.run("DELETE FROM aliases WHERE kind = 'symbol' AND json_extract(meta, '$.by') = 'vue'");
  const rows = raw
    .prepare(
      `SELECT s.id, f.path FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE s.kind = 'file' AND f.path GLOB '*.vue'`,
    )
    .all() as { id: string; path: string }[];
  const insert = raw.prepare(
    `INSERT OR IGNORE INTO aliases (alias, target, kind, meta) VALUES (?, ?, 'symbol', '{"by":"vue"}')`,
  );
  for (const row of rows)
    insert.run(
      row.path
        .split('/')
        .pop()!
        .replace(/\.vue$/, ''),
      row.id,
    );
  return { aliases: rows.length };
}
