/**
 * The complete database schema, as an ordered list of migrations.
 *
 * Rules for this file:
 *  - Migrations are append-only. Never edit a shipped migration; add a new one.
 *  - `SCHEMA_VERSION` is the count of migrations and is asserted in tests.
 *  - No language or framework vocabulary belongs here. `kind` and `type` columns
 *    are free-form strings validated against the registry at write time, so a
 *    pack can introduce a new node or edge kind without a migration.
 */

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial',
    sql: `
--------------------------------------------------------------------------------
-- meta ------------------------------------------------------------------------
--------------------------------------------------------------------------------
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

--------------------------------------------------------------------------------
-- files -----------------------------------------------------------------------
--------------------------------------------------------------------------------
CREATE TABLE files (
  id           INTEGER PRIMARY KEY,
  path         TEXT    NOT NULL UNIQUE,   -- repo-relative, forward slashes
  lang         TEXT,                      -- null until a language pack claims it
  content_hash TEXT    NOT NULL,
  size         INTEGER NOT NULL,
  mtime        INTEGER,
  indexed_at   INTEGER NOT NULL
) STRICT;

--------------------------------------------------------------------------------
-- scopes ----------------------------------------------------------------------
-- The lexical scope tree. This is what makes resolution correct rather than
-- name-guessed: every reference records the scope it was written in, and
-- resolution walks parent_id upward.
--------------------------------------------------------------------------------
CREATE TABLE scopes (
  id         INTEGER PRIMARY KEY,
  file_id    INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  parent_id  INTEGER REFERENCES scopes(id) ON DELETE CASCADE,
  kind       TEXT    NOT NULL,            -- file|namespace|class|function|block
  name       TEXT,
  line_start INTEGER NOT NULL,
  line_end   INTEGER NOT NULL,
  off_start  INTEGER NOT NULL,
  off_end    INTEGER NOT NULL
) STRICT;

--------------------------------------------------------------------------------
-- symbols ---------------------------------------------------------------------
-- id is content-stable: hash(lang, qname, discriminator). It survives line
-- shifts, reformatting, and moves within a file.
--------------------------------------------------------------------------------
CREATE TABLE symbols (
  id            TEXT    PRIMARY KEY,
  file_id       INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  scope_id      INTEGER REFERENCES scopes(id) ON DELETE SET NULL,
  kind          TEXT    NOT NULL,         -- registry-validated
  name          TEXT    NOT NULL,
  qname         TEXT    NOT NULL,         -- fully qualified: Foo\\Bar::baz
  lang          TEXT    NOT NULL,
  line_start    INTEGER NOT NULL,
  line_end      INTEGER NOT NULL,
  col_start     INTEGER NOT NULL,
  col_end       INTEGER NOT NULL,
  off_start     INTEGER NOT NULL,         -- inclusive, UTF-16 code units
  off_end       INTEGER NOT NULL,         -- exclusive
  doc           TEXT,                     -- only when a real doc comment exists
  signature     TEXT,
  inline_source TEXT,                     -- small bodies, to save a round trip
  meta          TEXT    NOT NULL DEFAULT '{}'
) STRICT;

--------------------------------------------------------------------------------
-- bindings --------------------------------------------------------------------
-- What a name means inside a scope: imports, "use" statements, aliases.
--------------------------------------------------------------------------------
CREATE TABLE bindings (
  scope_id      INTEGER NOT NULL REFERENCES scopes(id) ON DELETE CASCADE,
  local_name    TEXT    NOT NULL,
  target_qname  TEXT,
  target_symbol TEXT REFERENCES symbols(id) ON DELETE SET NULL,
  kind          TEXT    NOT NULL,         -- import|use|alias|param|self|this|...
  PRIMARY KEY (scope_id, local_name)
) STRICT;

--------------------------------------------------------------------------------
-- refs ------------------------------------------------------------------------
-- EVERY reference gets a row, resolved or not, with a confidence score.
-- Nothing is ever silently dropped: unresolved rows are the backlog that shows
-- where the language and framework packs are still blind.
--------------------------------------------------------------------------------
CREATE TABLE refs (
  id              INTEGER PRIMARY KEY,
  file_id         INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  scope_id        INTEGER REFERENCES scopes(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL,
  receiver        TEXT,
  role            TEXT    NOT NULL,       -- call|new|extends|implements|return-type|read|write
  line            INTEGER NOT NULL,
  col             INTEGER NOT NULL,
  off             INTEGER NOT NULL,
  resolved_symbol TEXT REFERENCES symbols(id) ON DELETE SET NULL,
  confidence      REAL    NOT NULL DEFAULT 0.0,
  meta            TEXT    NOT NULL DEFAULT '{}'
) STRICT;

--------------------------------------------------------------------------------
-- edges -----------------------------------------------------------------------
-- Endpoints are heterogeneous (symbols, entities, virtual event nodes), so
-- there is deliberately no foreign key here. Repeat call sites collapse into a
-- single row carrying every site in meta, which is what lets an agent locate
-- callers without opening a file.
--------------------------------------------------------------------------------
CREATE TABLE edges (
  src        TEXT NOT NULL,
  dst        TEXT NOT NULL,
  type       TEXT NOT NULL,               -- registry-validated
  confidence REAL NOT NULL DEFAULT 1.0,
  weight     REAL NOT NULL DEFAULT 1.0,
  meta       TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (src, dst, type)
) STRICT;

--------------------------------------------------------------------------------
-- entities --------------------------------------------------------------------
-- Framework-level objects: WP post types / taxonomies / REST routes / hooks,
-- Frappe DocTypes / whitelisted methods / scheduled jobs. Keyed by framework so
-- a WP action and a JS event of the same name cannot collide.
--------------------------------------------------------------------------------
CREATE TABLE entities (
  id         TEXT PRIMARY KEY,
  framework  TEXT NOT NULL,
  kind       TEXT NOT NULL,
  name       TEXT NOT NULL,
  defined_by TEXT REFERENCES symbols(id) ON DELETE SET NULL,
  meta       TEXT NOT NULL DEFAULT '{}'
) STRICT;

--------------------------------------------------------------------------------
-- deps ------------------------------------------------------------------------
-- Which files a file's resolution depended on. Drives incremental relink:
-- when F changes, re-resolve F and dependents(F) only -- not the whole repo.
--------------------------------------------------------------------------------
CREATE TABLE deps (
  file_id    INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  depends_on INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  PRIMARY KEY (file_id, depends_on)
) STRICT;

--------------------------------------------------------------------------------
-- indexes ---------------------------------------------------------------------
-- edges(src,type)/(dst,type) are composite because every traversal filters on
-- type; measured 6x better than capping output alone at 1.7M edges.
--------------------------------------------------------------------------------
CREATE INDEX idx_edges_src   ON edges(src, type);
CREATE INDEX idx_edges_dst   ON edges(dst, type);
CREATE INDEX idx_sym_name    ON symbols(name);
CREATE INDEX idx_sym_qname   ON symbols(qname);
CREATE INDEX idx_sym_file    ON symbols(file_id);
CREATE INDEX idx_scopes_file ON scopes(file_id);
CREATE INDEX idx_scopes_par  ON scopes(parent_id);
CREATE INDEX idx_refs_file   ON refs(file_id);
CREATE INDEX idx_refs_scope  ON refs(scope_id);
CREATE INDEX idx_refs_unres  ON refs(name) WHERE resolved_symbol IS NULL;
CREATE INDEX idx_ent_lookup  ON entities(framework, kind, name);
CREATE INDEX idx_deps_rev    ON deps(depends_on);
`,
  },
  {
    version: 2,
    name: 'fts',
    sql: `
-- Lexical search. Kept as an external-content-free table populated explicitly,
-- so a rebuild never silently diverges from symbols.
CREATE VIRTUAL TABLE symbol_fts USING fts5(
  symbol_id UNINDEXED,
  name,
  qname,
  path,
  doc,
  source,
  tokenize = 'unicode61 remove_diacritics 2'
);
`,
  },
  {
    version: 3,
    name: 'scope-owner',
    sql: `
-- Which symbol opens this scope, so a reference can be attributed to the
-- function or method it was written in by walking the scope chain upward.
-- Attributing by line number instead, picking the smallest declaration whose
-- span covers the line, would mis-attribute anything sharing a line and
-- silently drop references outside any declaration.
ALTER TABLE scopes ADD COLUMN symbol_id TEXT REFERENCES symbols(id) ON DELETE SET NULL;
CREATE INDEX idx_scopes_symbol ON scopes(symbol_id);
`,
  },
  {
    version: 4,
    name: 'binding-source-module',
    sql: `
-- Where an imported name came from: 'pydantic', './lib/util.js', 'App\\Models'.
-- Extractors always knew this and threw it away, which made every reference
-- into a dependency indistinguishable from one the packs are simply blind to.
-- A relative specifier that resolves to nothing is a real gap; a bare package
-- name that resolves to nothing is just code we were never asked to index.
ALTER TABLE bindings ADD COLUMN source_module TEXT;
`,
  },
  {
    version: 5,
    name: 'foreign-key-back-indexes',
    sql: `
-- Indexes for the columns that point AT symbols and scopes, not just the ones
-- that point away from them.
--
-- Re-indexing a file deletes its symbols and scopes, and SQLite then has to
-- honour every ON DELETE SET NULL that references them. Without these it scans
-- the whole refs table once per deleted symbol: 23-300ms per file on WordPress
-- core, which is minutes for a full re-index and made a re-index of an existing
-- database look like a hang. A fresh index never hit it, because there was
-- nothing to delete.
CREATE INDEX idx_refs_resolved  ON refs(resolved_symbol);
CREATE INDEX idx_bind_target    ON bindings(target_symbol);
CREATE INDEX idx_sym_scope      ON symbols(scope_id);
`,
  },
  {
    version: 6,
    name: 'file-provenance',
    sql: `
-- Where a file's code comes from, relative to the repository being indexed.
--
-- A property of the location, not of the name: \`wp_insert_post\` is platform code
-- when you index a plugin and first-party code when you index WordPress itself.
-- Symbols and edges inherit it by join, which is why this is one column here
-- rather than a field on every symbol.
--
-- first_party  written by whoever owns this repository
-- third_party  vendored: node_modules, vendor/, a library committed into the tree
-- platform     the framework this repository runs on, when it is in the tree
-- generated    machine-produced: a bundle, a compiled asset
-- test         the repository's own test suites (tests/, *Test.php, *.test.ts)
ALTER TABLE files ADD COLUMN provenance TEXT NOT NULL DEFAULT 'first_party';
CREATE INDEX idx_files_provenance ON files(provenance);
`,
  },
  {
    version: 7,
    name: 'refs-file-off',
    sql: `
-- resolveChainedReceivers (and any other pass locating one ref by another's
-- byte offset within the same file) joins refs to itself on
-- (file_id, off = json_extract(meta, '$.receiverRefOff')). idx_refs_file only
-- covers file_id, so that join seeks the file then linear-scans every ref in
-- it looking for the matching offset -- O(refs in file) per outer row. This
-- composite index turns it into a single seek; measured 9x on a 272k-ref
-- resolve (0.60s -> 0.07s for the query alone).
CREATE INDEX idx_refs_file_off ON refs(file_id, off);
`,
  },
  {
    version: 8,
    name: 'documents-and-execution',
    sql: `
ALTER TABLE symbols ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE symbols ADD COLUMN summary TEXT NOT NULL DEFAULT '';
ALTER TABLE symbols ADD COLUMN doc_fields TEXT NOT NULL DEFAULT '{}';
ALTER TABLE symbols ADD COLUMN doc_drift INTEGER NOT NULL DEFAULT 0;
CREATE TABLE control_kinds (kind TEXT PRIMARY KEY, weight REAL NOT NULL);
CREATE TABLE edge_roles (kind TEXT PRIMARY KEY, role TEXT NOT NULL);
CREATE TABLE entry_points (symbol_id TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(symbol_id, kind));
CREATE TABLE flows (id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, entry_kind TEXT NOT NULL, fingerprint TEXT NOT NULL);
CREATE TABLE flow_steps (flow_id TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE, node_id TEXT NOT NULL, depth INTEGER NOT NULL, confidence REAL NOT NULL, PRIMARY KEY(flow_id,node_id));
CREATE INDEX idx_flow_steps_node ON flow_steps(node_id);
CREATE TABLE clusters (id TEXT PRIMARY KEY, kind TEXT NOT NULL, tags TEXT NOT NULL, fingerprint TEXT NOT NULL);
CREATE TABLE cluster_members (cluster_id TEXT NOT NULL REFERENCES clusters(id) ON DELETE CASCADE, symbol_id TEXT NOT NULL, PRIMARY KEY(cluster_id,symbol_id));
CREATE INDEX idx_cluster_members_symbol ON cluster_members(symbol_id);
CREATE TABLE export_fingerprints (cluster_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
CREATE TABLE file_health (path TEXT PRIMARY KEY, syntax_errors INTEGER NOT NULL, secrets TEXT NOT NULL);
`,
  },
  {
    version: 9,
    name: 'cluster-entry-membership',
    sql: `CREATE TABLE IF NOT EXISTS cluster_flows (cluster_id TEXT NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,flow_id TEXT NOT NULL,PRIMARY KEY(cluster_id,flow_id));`,
  },
  {
    version: 10,
    name: 'source-aliases',
    sql: `CREATE TABLE aliases (alias TEXT NOT NULL,target TEXT NOT NULL,kind TEXT NOT NULL,meta TEXT NOT NULL,PRIMARY KEY(alias,kind));`,
  },
  {
    version: 11,
    name: 'resolution-surfaces',
    sql: `
CREATE TABLE file_shapes (file_id INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE, shape TEXT NOT NULL);
CREATE INDEX idx_refs_name ON refs(name);
CREATE INDEX idx_refs_receiver ON refs(receiver);
CREATE INDEX idx_bind_qname ON bindings(target_qname);
`,
  },
  {
    version: 12,
    name: 'flow-diagnostics',
    sql: `
CREATE TABLE flow_diagnostics (
  flow_id TEXT PRIMARY KEY REFERENCES flows(id) ON DELETE CASCADE,
  diagnostics TEXT NOT NULL
) STRICT;
`,
  },
  {
    version: 13,
    name: 'family-quality',
    sql: `
CREATE TABLE cluster_quality (
  cluster_id TEXT PRIMARY KEY REFERENCES clusters(id) ON DELETE CASCADE,
  quality TEXT NOT NULL
) STRICT;
INSERT INTO meta(key,value) SELECT 'clusters_stale','true' WHERE EXISTS(SELECT 1 FROM clusters) ON CONFLICT(key) DO UPDATE SET value='true';
`,
  },
];

export const SCHEMA_VERSION = MIGRATIONS.length;
