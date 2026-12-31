/**
 * Emit a labelling worksheet for resolution ground truth.
 *
 * Indexes a tree, resolves it, and prints every reference site with what the
 * resolver currently produced. A human then edits `expect` to what the target
 * *should* be -- a qualified name, or null for "must abstain" (a builtin, an
 * external library, or genuinely dynamic dispatch).
 *
 * Seeding the worksheet from current output is a real risk: it biases a
 * labeller toward blessing whatever the resolver already did. The `got` field
 * is kept separate from `expect` for exactly that reason -- a label is only
 * worth having if it was checked against the source, not against the output.
 *
 *   bun run scripts/label-refs.ts <root> [--sample N] [--unresolved]
 *
 * `--sample` takes an evenly-spaced slice rather than a random one, so a repeat
 * run on an unchanged tree emits the same worksheet.
 */
import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';

const args = process.argv.slice(2);
const root = args.find((a) => !a.startsWith('--'));
if (!root) {
  console.error('usage: bun run scripts/label-refs.ts <root> [--sample N] [--unresolved]');
  process.exit(1);
}

const sampleAt = args.indexOf('--sample');
const sample = sampleAt >= 0 ? Number(args[sampleAt + 1]) : 0;
const onlyUnresolved = args.includes('--unresolved');

const registry = buildRegistry();
const db = GraphDb.open({ path: ':memory:', root });
await index({ root, db, registry });
resolve({
  db,
  interop: registry.languageInterop(),
  globals: registry.runtimeGlobals(),
  builtins: registry.languageVocabulary(),
  platforms: registry.platforms(),
});

const rows = db.db
  .prepare(
    `SELECT f.path, r.line, r.name, r.receiver, r.role, r.confidence,
            s.qname AS got
       FROM refs r
       JOIN files f ON f.id = r.file_id
       LEFT JOIN symbols s ON s.id = r.resolved_symbol
      ${onlyUnresolved ? 'WHERE r.resolved_symbol IS NULL' : ''}
      ORDER BY f.path, r.line, r.name`,
  )
  .all() as {
  path: string;
  line: number;
  name: string;
  receiver: string | null;
  got: string | null;
  confidence: number;
  role: string;
}[];

const step = sample > 0 && rows.length > sample ? rows.length / sample : 1;
const picked = step === 1 ? rows : Array.from({ length: sample }, (_, i) => rows[Math.floor(i * step)]!);

console.log(
  JSON.stringify(
    picked.map((r) => ({
      at: `${r.path}:${r.line}:${r.name}`,
      ...(r.receiver ? { receiver: r.receiver } : {}),
      role: r.role,
      got: r.got,
      confidence: r.confidence,
      expect: '<< FILL IN: qualified name, or null for "must abstain" >>',
    })),
    null,
    2,
  ),
);
console.error(`${picked.length} of ${rows.length} reference sites`);
db.close();
