# Architecture

How Saguri is built, for contributors. The user-facing explanation of indexing, resolution and limits is in [How Saguri works](docs/how-saguri-works.md); [CONTRIBUTING.md](CONTRIBUTING.md) covers the workflow.

## Layers

Saguri is a stack of layers whose dependencies point one way, and CI enforces the direction. Language and framework knowledge lives only in packs, which are leaves.

```mermaid
flowchart TB
  CLI["cli + skill (agents)<br/>brief, refs, trace, path, impact, hook,<br/>entity, flow, show, status; prompt hook"]
  UI["ui (optional visualizer)<br/>impact, call path, hook flow, DocTypes,<br/>clusters, blind spots"]
  Q["query: brief, refs, trace and path (visited-set BFS), impact, search, blind-spot accounting"]
  F["flow: entry points, flows, flow families (weighted Jaccard, complete linkage), communities (seeded Louvain), stable cluster IDs"]
  R["resolve: evidence ladder with confidence and abstention; hop linker for hooks, REST, frappe.call, cron"]
  P["parse: native Tree-sitter in worker threads; scopes, symbols, bindings, refs, literals, doc comments"]
  I["index: discover, secret scan, content hash, parse cache, incremental relink"]
  C["core: schema, migrations, stable symbol IDs"]
  DB[(".saguri/graph.sqlite<br/>tables and FTS5 in one file")]
  PK["packs: php, js-ts, python, wordpress, frappe, config"]
  CLI --> Q
  UI --> Q
  Q --> F --> R --> P --> I --> C --> DB
  PK -. plug into .-> P
  PK -. plug into .-> R
```

| Layer | Responsibility |
| --- | --- |
| `core` | Schema, migrations, stable IDs. No language or framework knowledge |
| `index` | File discovery, secret scan, hashing, a content-hash parse cache, incremental writes |
| `parse` | Pinned native Tree-sitter grammars in `worker_threads`, optional custom WASM grammars, per-file extraction, doc comment parsing |
| `resolve` | Scope and binding tables, the SQL resolver, framework hop linking. No framework knowledge: hops come from packs |
| `flow` | Entry points, flows, execution clusters |
| `query` | Every read: brief, refs, trace, path, impact, search, blind-spot accounting |
| `cli` | Subcommands, the embedded skill, the hook installer |
| `ui` | Optional local visualizer over the same query functions |
| `packs/` | php, js-ts, python, wordpress, frappe, config |

**Stack:** Node.js 24, TypeScript (ESM), pinned native Tree-sitter bindings for the built-in packs, and SQLite (WAL, FTS5, recursive CTEs) as the only store. Vendored `web-tree-sitter` grammars remain available for custom packs. The parse pool currently caps at four workers; small dirty batches use the main thread. [Getting started](docs/getting-started.md#prerequisites) lists installation and platform requirements.

## Package ownership

The layers above map onto npm workspaces. The CLI translates arguments into typed engine options; the engine coordinates indexing, including flow and cluster computation.

| Package | Owns |
| --- | --- |
| `@saguri/core` | SQLite access, append-only schema migrations, IDs, hashing, canonical publication |
| `@saguri/parse` | Reusable parsers, extraction types and the parser worker pool |
| `@saguri/registry` | Pack contracts and the built-in pack list |
| `@saguri/indexer` | Discovery, provenance, sanitized parse cache, ordered writes, change tracking and the index lock |
| `@saguri/resolve` | Conservative language resolution and incremental invalidation |
| `@saguri/query` | Lookup, search, context, refs, paths, traces, impact and status |
| `@saguri/flow` | Stored flows, flow families, graph communities, tags and cluster fingerprints |
| `@saguri/engine` | The `indexGraph` orchestration API |
| `@saguri/tools` | Agent-facing command definitions and the generated skill text |
| `@saguri/cli` | Command parsing, output budgets and agent installation |
| `@saguri/viz` | Visualization support |

Language and framework knowledge lives in `packs/`: `php`, `js-ts`, `python`, `wordpress`, `frappe` and `config`.

## Storage tables

Each repository has one SQLite file, `.saguri/graph.sqlite`.

| Table | Holds |
| --- | --- |
| `files` | Path, language, content hash, provenance |
| `scopes` | Namespace, class, function and block tree per file. Resolution walks it upward |
| `symbols` | ID, kind, name, qname, line and offset range, signature, small inline body, doc fields and summary |
| `bindings` | What a name means in a scope: import, `use`, alias, typed parameter |
| `refs` | Every reference, resolved or not, with role, receiver and confidence |
| `edges` | Source, target, type, confidence, `source` (static or runtime), optional `condition`, exact call sites |
| `entities` | Hooks, post types, REST routes, DocTypes, options, meta keys, literals, packages ... |
| `flows`, `flow_steps` | Entry point and its ordered trace |
| `clusters`, `cluster_members` | Flow families and communities, with stable IDs |
| `deps` | File to the files its resolution relied on |
| `symbol_fts` | FTS5 over names, qnames, paths, doc summaries, signatures and literals |

## Time complexity

These are implementation cost models, not measured asymptotic guarantees. Parsing and relinking are incremental, but discovery, shared resolver tables and cluster rebuilding still include whole-graph work. Mutable WAL storage is the default; explicit canonical publication copies and sorts the complete graph. Query output limits do not bound rows examined for sorting, counting or candidate matching. `path` has a depth limit but no node/frontier cap.

Notation: **N** source bytes, **F** files, **S** symbols, **R** references, **E** edges, **W** parse workers, **h** scope-chain depth (capped at 64), **d** traversal depth, **k** a result/frontier cap, **Δ** invalidated files plus dependents. An indexed lookup has a seek cost of O(log n), plus the cost of every matching row and any grouping/sorting. **M** denotes matching rows, not returned rows; **J** denotes materialized join rows; **A** denotes all written fact rows; **G** denotes graph rows. String/JSON byte costs are additional where relevant.

### Indexing

| Task | Algorithm | Time |
| --- | --- | --- |
| Discover | Git listing or directory walk, filters, deterministic path sort | O(path bytes + F log F), plus configured pattern checks |
| Secret scan | Full-text regex scans, literal entropy, sorted distinct secrets, replacement per secret | Scan/entropy work plus O(V · N + V log V) for V distinct detected secrets; replacement repeatedly scans text |
| Hash + cache check | Source hashing, hashed filesystem cache key, JSON cache read/write | O(bytes hashed + cache payload bytes + F filesystem operations); no cache B-tree |
| Parse + extract, incl. doc comments | Tree-sitter plus AST helpers, doc lookup and symbol-span hashing | Near-linear typical parsing work; helper scans and overlapping symbol spans add work. O(N/W) is an ideal latency model, not a guarantee; a completed batch overlaps one 64-file worker batch, but ordered batch barriers and one serial writer still limit latency |
| Write rows | Indexed inserts/upserts of symbols, references, scopes, bindings and other facts | Roughly O(A log G + serialized bytes) cold; updates/deletes include affected rows and cascading work |
| Resolve | Scope materialization, indexed candidate joins, grouping/window sorts and inference | Depends on scope rows, binding/candidate multiplicity J and temporary-index/sort work; not generally O(R h log S). Two inference phases each allow 4 rounds; binding/re-export work has separate 64-step bounds. Incremental builds also scan shared global tables |
| Hook and hop linking | Indexed sites, scoped ownership, entity/edge upserts, pattern and dynamic-name matching | Includes O(X h) ownership rows, indexed writes, O(P · H) pattern checks and O(D · H) dynamic candidate materialization, plus string/JSON costs |
| Frappe pass | Auxiliary/source-file scans, Python symbol maps, data parsing and dotted-path resolution | Includes O(F + S) setup, input bytes and output writes; L suffix fallback lookups can scan O(L · S) map entries |
| Flows | Stored bounded BFS from each entry; incremental invalidation | Sum of trace costs and persisted steps over recomputed entries, plus whole-table bookkeeping scans even incrementally |
| Flow families | IDF-weighted signatures, weighted-prefix inverted index, weight-ratio bound, exact weighted Jaccard, greedy complete linkage | Signature SQL plus O(total signature tokens) weighting and a prefix sort per new family; each flow is then checked against every representative of each candidate family its tokens reach, and each comparison scans both signatures. Heavy hubs can make comparisons quadratic in the flows of one entry kind. Family quality adds pairwise scores within each family (at most 100 flows) |
| Communities | Seeded Louvain, sorted graph materialization, connectivity splitting and singleton folding | Depends on Louvain passes, graph sorting, connectivity work and membership sorting. Singleton folding is O(S + E + scopes · depth) plus a sort of S members. Group accumulation now appends in amortized O(S); unused O(Fl · S) entry matching was removed. No general O(E log S) guarantee |
| Canonical cluster IDs and fingerprints | Hash sorted membership/flow identity; shared symbol snapshot | One symbol snapshot shared with labels, membership sorting/bytes and map lookups per member. Membership changes change IDs; no overlap/Jaccard matching of previous clusters |
| Canonical publication | Sorted SQLite copy, remapped file/scope/reference IDs, VACUUM INTO | O(graph rows · log graph rows) |
| FTS5 build | Inverted-index insertion plus symbol/file scan | Roughly input token bytes plus SQLite index maintenance; incremental deletes/inserts and final count have extra cost |

### Queries

| Command | Algorithm | Time |
| --- | --- | --- |
| `refs` | Indexed adjacency, symbol/file joins, ranking and exact count | Seek plus all matching adjacency M, joins and top-k sort work; returning k does not bound M |
| `hook` | Name filter, indexed handler/fire adjacency and sorting | Name-only entity lookup scans the entity table with current indexes, plus matching adjacency and sorting |
| `entity` | Substring filter, order and exact count | Leading-wildcard matching can scan all entities; optional framework/kind filters narrow it |
| `show` | Symbol lookup plus caller/callee counts | O(log S + matching incident edges), before shared name lookup cost |
| Shared name/short-ID lookup | Exact ID, then `substr(id,1,?)`, then qualified/name lookup | Exact ID uses the primary key; prefix scan can examine O(S) IDs even for an eventual name match |
| `search` | FTS5 prefix MATCH, joined result ranking, AND then optional OR | Posting expansion, match joins and ranking of M matches; result cap does not cap postings/matches |
| `brief` | Search, details, one-hop relations and per-term hook/entity lookup | Sum of those operations; per-term entity scans can add O(t · entity count) |
| `trace`, `impact` | BFS with visited/depth/fanout/node caps and confidence products | At most k visited nodes, but each adjacency query can examine/sort the node's full matching degree; depends on examined edges, not only k |
| `path` | Bidirectional BFS with visited sets and depth cap | Examined nodes/edges and indexed adjacency costs; no k cap, and b^(d/2) is only a balanced-search heuristic |
| `flow` | Ordered list or entry filter | Limited ordered list is bounded; entry filter scans flows without an entry_id index |
| `status` | CLI snapshot plus git HEAD/history check | Constant graph work for ordinary CLI snapshot; `--verify` reads/hashes files. Query API `status(db)` counts graph rows and unresolved refs |

## Canonical database publication

The default index updates its working SQLite database in place. A read-only preflight verifies source hashes, discovery, schema, pipeline stamps, previous completion and requested cluster state before skipping unchanged work. Declaration fingerprints exclude body hashes and coordinates, allowing body-only edits to avoid relinking unrelated callers. Changed names revisit successful, ambiguous and negative lookups; module/global binding changes conservatively relink the whole graph.

`index --canonical` additionally builds a new SQLite database with sorted rows and remaps integer IDs and their foreign keys, then publishes a compact canonical file. File modification times and graph freshness timestamps are normalized; actual freshness and indexed HEAD stay in `.saguri/status.json`. The sidecar does not participate in graph byte comparisons. The regression suite compares fresh, edit-and-revert and deletion histories, including a framework fixture. Canonical publication adds whole-graph work when requested. Mutable and canonical history tests compare the final canonical artifacts.

The reference-scale table above preserves the old source and resolver-only denominators. Current measurements count auxiliary manifests separately and split generic resolver edges from new pack edges.

## Engine API

`@saguri/engine` exports the function the CLI's `index` command calls:

```ts
indexGraph(root: string, options?: GraphIndexOptions)

interface GraphIndexOptions {
  full?: boolean;
  parallel?: boolean | number;
  canonical?: boolean;
  skipResolve?: boolean;
  skipPasses?: boolean;
  clusters?: boolean;
  clustersOnly?: boolean;
  sourceSha?: string;
  provenanceRules?: readonly ProvenanceRule[];
}
```

Pass an absolute repository root. Parsing runs in parallel by default, capped at four workers, and small batches skip the pool. Flows and clusters are computed when needed. `clusters: false` skips clustering but still updates flows. `clustersOnly: true` recomputes clusters from the stored graph without discovering or ingesting changed files. `skipResolve` and `skipPasses` are diagnostic controls; normal callers run the whole pipeline.

`provenanceRules` take the same shape as `.saguri.json` rules, `index?: boolean` included. Pack defaults, config rules and caller rules apply in that order, and the last matching rule decides both ownership and indexing. An omitted `index` means `true`.

```ts
await indexGraph(root, {
  provenanceRules: [
    { pattern: 'plugins/woocommerce/**', provenance: 'third_party', index: false },
    { pattern: 'plugins/woocommerce/my-extension/**', provenance: 'first_party', index: true },
  ],
});
```

Skipped inputs have no rows in `files` or the extraction and analysis tables. A lightweight path and provenance manifest backs installed-unit inventory and the `skipped_by_rule` counts. A file-reader pack can declare `inventoryMatch` patterns for skipped header candidates; only their first 8 KiB are read and hashed, outside indexed-source identity. The `index` flag is part of `provenance_signature`, so disabling indexing removes old facts and enabling it extracts only the newly included source. Caller rules are stored, so `status --verify` uses the same selection as the API call.

The returned report lists failures, truncation, retained framework and manifest diagnostics, snapshot identity, timings, and resolution, flow and cluster work. An unchanged run reports zero parsing and can return `flows: null` and `clusters: null`: nothing needed recomputing, not that those tables are empty. A clusters-only run has its own report shape. Read the report rather than assuming every run does every phase. Pipeline stamps hash the production sources of core, indexer, resolve, query, engine, flow and registry, plus the extraction stamp.

### Calling the compiled modules

Saguri ships as one compiled workspace; the `@saguri/*` packages are not published on their own. `scripts/build.ts` compiles TypeScript to JavaScript in `dist/`, rewrites package exports, copies grammars and skills, and creates the root CLI entry point. Run `npm ci --omit=dev` inside `dist/` before using it on its own; `scripts/install.sh` does this.

A script placed inside that installed `dist/` directory can import the workspace packages:

```js
import { indexGraph } from '@saguri/engine';
import { GraphDb } from '@saguri/core';

const root = process.argv[2]; // absolute indexed repository path
if (!root) throw new Error('Pass a repository root');
const report = await indexGraph(root, { parallel: false });
if (report.status !== 'ok' || ('truncated' in report && report.truncated)) {
  throw new Error('Indexing did not complete successfully');
}

const db = GraphDb.open({ root, readonly: true });
try {
  if (db.getMeta('clusters_stale') !== 'false') {
    throw new Error('Clusters are stale or missing');
  }
  const clusters = db.db.prepare('SELECT id, kind, tags, fingerprint FROM clusters ORDER BY id').all();
  process.stdout.write(JSON.stringify(clusters) + '\n');
} finally {
  db.close();
}
```

Save it as `dist/consume.mjs` and run `node dist/consume.mjs /absolute/path/to/project` from the checkout. Close database handles in `finally`. The module API does not check freshness itself; that policy belongs to the caller.

A service in another repository should deploy the installed Saguri workspace alongside it and run the CLI or load the compiled modules explicitly. Adding the source repository as a Git dependency does not turn each workspace into a separately consumable package.

## Persistent state and compatibility

State lives in `<project>/.saguri/`:

- `graph.sqlite` and its SQLite sidecars: the graph, framework facts, flows and clusters.
- `status.json`: cached status, indexed source and build identity, completeness and the verification snapshot.
- `index.lock`: per-repository indexing ownership.
- Agent-install state and local usage files.

`status.json.snapshot_identity` records the indexed input digest, ownership signature, schema, pipeline and extraction stamps, the Saguri build ref and version, and the index time. Git HEAD and cleanliness are observed before and after ingestion, and files and the discovered input set are checked before the snapshot is marked verified. `source_sha_verified` also requires indexed source bytes to match the committed Git blobs. Dirty worktrees and a caller-provided `sourceSha` are recorded as unverified attribution.

The parse cache location comes from the indexer's cache configuration; `SAGURI_CACHE_DIR` lets several indexes share sanitized results. Schemas use append-only migrations, so a table from an early migration that is no longer used (`export_fingerprints`) remains and existing indexes keep opening. Canonical publication leaves that table out of the graph bytes. An older build refuses a database with a newer schema.

## Verification

Run from a checkout:

```sh
npm ci
npm run typecheck
npm test
node scripts/check-pack-isolation.ts
node scripts/score-labels.ts packages/resolve/ground-truth/fixtures packages/resolve/ground-truth/labels.json
npm run build
node scripts/demo-smoke.ts
python3 scripts/check-native-install.py
```

`check-pack-isolation.ts` fails if framework vocabulary reaches `packages/` or a core package imports a pack outside the registry. `score-labels.ts` scores the hand-labelled trap fixtures. `check-native-install.py` installs the compiled workspace in isolation with production dependencies only, parses all five built-in language IDs with four workers, checks foreign keys and confirms that clusters were computed.
