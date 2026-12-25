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
- `.gitignore`: hides the whole directory from git. `stateDirectory` in `packages/core` writes it whenever it creates the directory.

State files store no absolute paths: `status.json` and `install.json` are relative to the project root, and readers fill the root in from the path they were given. Indexes and installs written by 1.0.0 hold absolute ones. They still open and uninstall, and the next `index` or `install` rewrites them.

`status.json.snapshot_identity` records the indexed input digest, ownership signature, schema, pipeline and extraction stamps, the Saguri build ref and version, and the index time. Git HEAD and cleanliness are observed before and after ingestion, and files and the discovered input set are checked before the snapshot is marked verified. `source_sha_verified` also requires indexed source bytes to match the committed Git blobs. Dirty worktrees and a caller-provided `sourceSha` are recorded as unverified attribution.

The parse cache location comes from the indexer's cache configuration; `SAGURI_CACHE_DIR` lets several indexes share sanitized results. Schemas use append-only migrations, so a table from an early migration that is no longer used (`export_fingerprints`) remains and existing indexes keep opening. Canonical publication leaves that table out of the graph bytes. An older build refuses a database with a newer schema.

## Indexing and resolution in depth

The user-facing summary is in [How Saguri works](docs/how-saguri-works.md). This section keeps the detailed rules.

### Discovery and incremental runs

**Discover.** `git ls-files` plus `.gitignore`. Each file gets a provenance: `first_party`, `platform`, `third_party`, `generated` or `test`. Test suites (`tests/`, `test/`, `Tests/`, `Test/`, `__tests__/`, `spec/`, `*Test.php`, `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.py`, `tests.py`, `test.py`, `conftest.py`) are `test` unless they sit inside vendored or generated code; they stay searchable and appear as callers, but contribute no framework entities, entry points, flows or clusters, and rank after first-party code in `brief`.

**Incremental runs.** The `deps` table records which files each file's resolution relied on. A change re-resolves that file, its dependents, and any file whose unresolved names it now declares. A run that changed nothing skips resolve. An incremental run gives the same bytes as a fresh index.

**Performance targets:** WordPress core (2,099 files, 666k LOC) indexed cold in under 40 s on a laptop, parsing in under 2 s with 8 workers, and a one-file edit relinking only its dependents.

### Node and edge kinds

**Node kinds.** Code: function, method, class, interface, trait, enum, constant, property, module. WordPress: hook, post type, taxonomy, REST route, block, shortcode, CLI command, cron event, option, transient, meta key, script or style handle, capability, table. Frappe: DocType, field, whitelisted method, doc_event, scheduled job, patch, fixture. Literals: header name, API host. Config: package `name@version`, CI workflow, dependabot, phpunit, wp-env.

**Edge kinds.** `calls`, `new`, `extends`, `implements`, `uses_trait`, `imports`, `registers`, `fires` and `listens` (with priority), `dispatches`, `reads` and `writes` (meta, options, tables, DocTypes), `calls_api`, `enqueues`, `depends_on`, `links_to` (DocType Link), `step_of`, `member_of`. The vocabulary is registered by packs, so a new kind needs no migration.

**Every node carries** its path, line range and the file's content hash.

**Stable IDs.** A symbol ID is `hash(lang + path + qname + ordinal)`, so it survives body edits, edits above the symbol, reformatting and moves within a file. Moving a declaration to another file changes its ID; there is no rename map.

### Resolution rules

**Calls on the current object also reach the overrides.** `$this->m()` and `static::m()` in PHP, `this.m()` in JS/TS and `self.m()` in Python name the object's runtime class, not the class the code is written in. Such a call keeps its ladder answer (usually the base declaration at 0.90) and also gets a `calls` edge to every override of `m` in a descendant class, at 0.70 with `meta.dispatch = "override"`. An abstract controller's constructor calling `$this->register_routes()` therefore shows up as a caller of each subclass's `register_routes`, and `trace`, `impact`, `path` and flows continue through it. The edge sits below every rung that names its target and above the 0.5 default floor, so a stricter `--min-confidence` drops it. `self::m()` and `parent::m()` name a fixed class and never dispatch, and neither does a call bound to a private method of the class it is written in (PHP `private`, JS `#name`, Python `__name`), except PHP's late-bound `static::m()`, which PHP looks up on the runtime class. Only hierarchy links resolved at 0.5 or above are followed, so a parent picked from same-named candidates never produces one. A stronger edge between the same pair is left alone; a weaker name-rung guess at one of the overrides is raised to this tier and marked.

**Constructing a class runs its constructor.** A construction resolved to a class (`new X`, or calling a Python class) also gets a `calls` edge, at the construction's confidence, to the constructor `X` declares or else the nearest one an ancestor declares (`__construct`, `constructor`, `__init__`, marked by the packs). A PHP trait's constructor runs ahead of the parent's, and an interface's never runs. When two branches of a multiple-inheritance hierarchy each offer one, none is chosen, since method-resolution order decides. A trace from `new ExampleController()` therefore reaches the abstract base's `__construct` and, through dispatch, the subclass's `register_routes`.

**A loader's list of classes is a list of references.** In PHP, `foreach ( self::MODULES as $class_name ) { new $class_name(); }`, where `MODULES` is a constant of the same class holding `Foo::class` entries, records a construction of each listed class at the `new`, with `meta.classList`. Keyed entries (`'mailer' => Mailer::class`) count, and names resolve against the namespace and imports (including an aliased prefix such as `Mods\One::class`) as PHP would. `$class_name::instance()` likewise becomes a call on each listed class. `static::` and an inline `[ Foo::class, ... ]` literal work the same way. A list in another class, a loop that reassigns its variable, and a closure or nested loop that rebinds it are left alone.

**It abstains when a guess would be wrong.** Bare function and type names in ES modules and Python modules do not become trusted cross-module links without import evidence. An import of another package is recorded as external. A receiver whose stated type lacks the member, a call on a runtime global (`Math`, `$`, `_`), a call on a global variable the repository never assigns (`global $db; $db->query()`, `$GLOBALS['db']->query()` or a PHP `$db->query()` at file level, with no write to `$db` anywhere; any assignment, reference assignment, destructuring or loop variable counts as a write), a language builtin (`substr`, `len`) and a cross-language name match all stay unresolved instead of being guessed. A global is typed when every statement in the repository names one class for it: a `new` assigned in a function that declares it `global`, or at the top level of a file. A write through `$GLOBALS['x']` counts as an assignment but types only `$GLOBALS['x']` in the scope that wrote it. Script files share one global namespace per language group; a module's globals (a Python `global`) are its own top level. A global the repository assigns without a readable type (a factory call, `$this`, two classes that disagree) keeps the name rungs, as do untyped parameters and locals: refusing those for every untyped receiver loses more correct edges than it removes.

**Tie-breaks and inference.** Argument count only breaks ties inside an ambiguous rung. Typed rungs run to a fixpoint (up to 4 rounds) so a fluent chain resolves one link per round. Inferred types live in a temp table and never in `bindings`, so inference does not persist history-dependent binding state. A name assigned two different types in one scope is treated as untyped.

**Unresolved references are classified, not hidden.** Each one lands in a tier: language builtin, runtime or external, platform, into a dependency, declared nowhere here, or unknown. Builtin lists are generated from the real PHP, Python and JS runtimes at development time and checked in.

**Platform calls end at a leaf.** A plugin or theme is usually indexed without WordPress beside it, so `esc_html()` or `new WP_Error()` has no declaration here. The WordPress pack ships a names-only catalog of core's functions and classes, generated from `php-stubs/wordpress-stubs` (MIT, version and commit recorded in `packs/wordpress/src/core-declarations.json`; regenerate with `scripts/gen-platform-catalog.ts`). A reference still unresolved after every rung, whose name core declares, lands in the `platform` tier and gets a `platform` edge to a leaf `platform:wordpress:<name>`. A bare call, `new`, `extends` or a static call on a core class matches; a namespace-qualified name or a call on a variable does not. The repository's own declaration of a name always wins, and a bare call to a core function is no longer guessed as a local method of the same name. The catalog applies only when the index calls a WordPress hook or registration function and declares fewer than half of core's functions, so WordPress itself and PHP code for other frameworks are unaffected. Platform edges are not control edges: flows, clusters and first-party counts ignore them.

### Clustering

Flows, flow families and communities are built in these steps, after entry points and flows:

1. **Execution signature.** Each flow becomes a weighted set of tokens: the first-party symbols it reaches (weight 1), directed control edges between successive trace depths (2), its concrete effects such as `writes:meta:_acme_asset_id`, `fires:acme_asset_imported` or `calls_api:<host>` (4), and the named hook, route or command that triggers its entry (4). Each weight is then scaled by inverse document frequency among flows of the same entry kind, so common evidence counts for little. Entry kind is a gate, not a token: only flows of the same kind are compared.
2. **Flow families.** Candidate families come from an inverted index over a weighted prefix of each family's first member's tokens. The prefix is long enough that no qualifying match can be missed. Exact weighted Jaccard then decides: at least 0.65 by default, or 0.8 when either signature has three or fewer tokens, with at least two shared tokens of which one is a symbol. Fully owned flows in different plugin or theme units never match. Families use deterministic greedy complete linkage: a flow joins the qualifying family with the highest minimum pairwise score, every pair in a family must qualify, and a family is capped at 100 flows.
3. **Communities.** Louvain (`graphology-communities-louvain`) over the symbol graph, with edges weighted by kind and confidence. A seeded random generator and fixed insertion order make it deterministic. A post-pass splits any community that is internally disconnected. A second post-pass folds singleton communities into the nearest community, because symbols nothing calls (unused methods, constants, module-level variables) are isolated in the edge graph and would otherwise each form a community of one. A singleton with edges joins the neighbouring community with the largest summed edge weight; an isolated symbol joins the community of its nearest enclosing symbol in the scope tree (a method follows its class, a local follows its function); an isolated top-level symbol joins the community holding most symbols of its file, or else groups with the file's other isolated top-level symbols. Every choice is made against the pre-fold communities, with ties broken by the smallest member ID, so the result does not depend on visit order. Only a file with a single isolated symbol and no other community keeps a singleton.
4. **Labels** are short tags from identifier tokens (TF-IDF) and the dominant hook or entity, for example `invoice save · invoice status · accounting api`. They are tags, not summaries.
5. **Canonical IDs.** Hash sorted membership, kind and flow identity. Body-only edits retain IDs; membership changes may change IDs. IDs do not depend on prior indexes.

**Truncation and fingerprints.** Each stored flow keeps diagnostics for the depth, fan-out and node caps it hit. `status` aggregates them with the affected entries and flows and the omitted expansions. Cycles, missing endpoints and rejected low-confidence candidates do not count as truncated expansions. Bounded steps affect family signatures, membership and fingerprints; communities use direct graph edges and are unaffected. A cluster fingerprint hashes member IDs and their source-span hashes, so it changes with code and membership but not with documentation-only edits, effects, tags or source coordinates.

### WordPress pack details

Hooks (`add_action`, `add_filter`, `do_action`, `apply_filters` and variants, `remove_*`) with priority, all callback forms, and pattern names. A name written as a constant (`self::HOOK`, `static::HOOK`, `parent::HOOK`, `Foo::HOOK`, a namespace `const` or a `define()`d name) is folded to its value when that value is one string literal, wherever it is declared. Names resolve as PHP resolves them: through `use const`, namespace aliases and grouped `use A\{B, C as D}` imports, `self`/`static`/`parent` in any letter case, `self::` and `parent::` in a trait method in each class that uses the trait (folded only when those classes agree), with a global fallback only when no namespaced constant of that name is declared, class names case-insensitively, `parent::` from the extended class, constants of used traits (nested ones too) ahead of inherited ones, and only calls to the builtin `define()` (an explicit `\define()` always counts). A competing definition whose value cannot be read blocks the fold. `static::` edges carry confidence 0.9 because a subclass may redeclare the constant. The same folding applies to option, meta, cron, route and handle names. `$this->name` folds to the string default its class (or a parent or used trait) declares, unless the class or an ancestor reassigns it with `$this->name = ...`; it carries confidence 0.9, like `static::`. A string concatenation (`$this->namespace . '/v' . $this->version`) folds when every piece does. Post types, taxonomies, REST routes (one entity per route: namespace and path joined, from a single option set or a list of them; every `callback` and `permission_callback` linked, in any callback form the hook graph accepts, `[ $this, 'method' ]` included; a namespace or path with pieces that cannot be read is kept as a `*` pattern route that still matches `apiFetch` paths at reduced confidence), `block.json` blocks, shortcodes and block render callbacks (resolved like hook callbacks), WP-CLI commands, cron events, options, transients, meta keys, capabilities, script and style handles with dependencies, `$wpdb` tables, template hierarchy, `theme.json`. `@wordpress/*` imports, `apiFetch` paths, header names, API hosts, `serialize_block`

The config pack keeps declared dependency ranges apart from resolved versions in dependency-edge metadata. It reads npm lockfile v1 nested dependencies, v2/v3 package maps, scoped packages, aliases and workspace links, and Composer runtime and development packages. An invalid manifest produces a structured, redacted diagnostic that stays until the pass runs again.

### Quality gates

The 200-site WordPress numbers below are historical measurements (118 positive sites and 82 abstentions). They are not verified for the current checkout: 90 labelled locations are absent, so that gate is not run. Current CI scores 54 corrected trap labels; additional small diagnostic samples do not establish repository-wide accuracy. Labels are read off source and intended semantics, never inferred from resolver output.

| Confidence floor | Precision | Recall | False edges |
| --- | --- | --- | --- |
| 0.9 | 100% | 17.8% | 0 |
| **0.5** | **100%** | **100%** | **0** |
| 0.2 | 91.5% | 100% | 11 |

The 0.2 row is why the ambiguous rung stays a labelled candidate list: counting it adds no correct answers and 11 wrong ones.

**Validation targets:**

- 54 trap fixtures across PHP, JS, TS and Python: two classes with the same member, a stub and a real function of one name, a local assigned two types, a jQuery `find` that must not reach the only `find` in the tree.
- Labelled samples per framework: WordPress at 100% precision, and Python, TypeScript and Frappe at 98% or better.
- Labelled cross-boundary call paths (hooks, REST, `frappe.call`, doc_events).
- Determinism: logical answers agree across histories; canonical publication must be byte-identical across fresh and incremental builds. Cluster IDs must be stable across runs.
- Pack isolation: core never names a framework.

| Reference scale | WordPress core | Frappe | fastapi |
| --- | --- | --- | --- |
| Files | 2,099 | 2,455 | 1,133 |
| Symbols | 29,796 | 42,827 | 6,817 |
| References | 155,532 | 126,861 | 17,672 |
| Edges | 56,412 | 47,005 | 4,347 |
| Confidently resolved, of references with a definition in the repo | 85.7% | 44.1% | 61.2% |

About 32% of WordPress core's references name something with no definition in the repo (`isset`, `substr`, `Math.round`), so the coverage row leaves them out. Frappe's lower figure reflects how dynamic its call sites are. These ratios track one repo over time and shouldn't be compared across repos.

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
