# How Saguri works

Saguri parses one repository with Tree-sitter, links every reference to what it means, and stores the result as a graph of symbols and framework entities in one SQLite file, `.saguri/graph.sqlite`. This page explains how that graph is built, how much to trust each edge, and what it cannot see. The package layout, storage tables, engine API and cost models are in [`ARCHITECTURE.md`](../ARCHITECTURE.md).

Four principles hold everywhere:

- **Code only, no LLM.** Every node and edge comes from source code, config files and git history. No LLM and no embeddings are used at index or query time.
- **Trustworthy edges.** Every link carries a confidence. Ambiguity is labelled, never hidden.
- **Deterministic.** Logical graph answers are independent of indexing history. `index --canonical` also produces byte-identical database artifacts.
- **Honest freshness.** `sgr status` reads the last-index snapshot and checks commits since its recorded HEAD. `--verify` additionally hashes disk files and verifies the parser stamp; the default path does not detect uncommitted disk edits.

## Indexing pipeline

`sgr index <repo>` runs nine steps. Steps 1 to 4 are per file, parallel and cached by content hash, so an unchanged file is never parsed again. Everything after step 4 touches only what changed.

1. **Discover.** `git ls-files` plus `.gitignore`. Each file gets a provenance: `first_party`, `platform`, `third_party`, `generated` or `test`. Test suites (`tests/`, `test/`, `Tests/`, `Test/`, `__tests__/`, `spec/`, `*Test.php`, `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.py`, `tests.py`, `test.py`, `conftest.py`) are `test` unless they sit inside vendored or generated code; they stay searchable and appear as callers, but contribute no framework entities, entry points, flows or clusters, and rank after first-party code in `brief`.
2. **Secret scan.** Literals that look like credentials (known token prefixes, high-entropy strings) are replaced by a fingerprint before anything is stored. The file is flagged in `status`.
3. **Hash and cache check.** The key is the file's content hash plus a version stamp of parser, grammars and extractors. A stamp mismatch forces a re-parse.
4. **Parse and extract.** Tree-sitter in worker threads emits scopes, symbols, bindings, references, literal arguments, doc comments, signatures and small bodies.
5. **Resolve.** The evidence ladder links each reference to a symbol with a confidence.
6. **Framework passes and hop linking.** Packs add hooks, entities, `hooks.py`, DocTypes and config facts, and link dispatch hops: hook fire to listener, REST call to route callback, `frappe.call` to whitelisted method.
7. **Flows.** Forward traces from every entry point.
8. **Clusters.** Flow families and communities, with stable IDs.
9. **Search index.** FTS5 index and unresolved-tier counts.

**Incremental runs.** The `deps` table records which files each file's resolution relied on. A change re-resolves that file, its dependents, and any file whose unresolved names it now declares. A run that changed nothing skips resolve. An incremental run gives the same bytes as a fresh index.

**Performance targets:** WordPress core (2,099 files, 666k LOC) indexed cold in under 40 s on a laptop, parsing in under 2 s with 8 workers, and a one-file edit relinking only its dependents.

## The graph, visually

### Nodes hold what a thing is; edges hold how two things connect

```mermaid
flowchart LR
  S["<b>Node: a code symbol</b><br/><i>Importer::import_asset</i><br/>id = hash(lang + path + qname + n)<br/>kind, name, qname, lang<br/>path + line range<br/>signature<br/>doc summary + @params<br/>small body, inlined<br/>provenance<br/>file content hash"]
  H["<b>Node: another code symbol</b><br/><i>Http::fetch</i><br/>id = hash(lang + path + qname + n)<br/>kind: method, lang: php<br/>path + line range<br/>signature, doc summary<br/>provenance, content hash"]
  S -- "calls" --> H
  E["<b>Edge: a connection</b><br/>type: calls<br/>confidence: 0.90<br/>evidence: receiver type stated<br/>sites: importer.php:131, :144<br/>weight: 2 (called twice)<br/>source: static<br/>condition: none<br/>meta: none (not ambiguous)"]
  S ~~~ E ~~~ H
```

Files are containers, not nodes. Nodes can also be framework entities: hooks, routes, options, meta keys, DocTypes and packages.

### Every edge comes from something written in the code

No guessing and no LLM: a reader matches the evidence, then writes the edge with its confidence.

| What the code says | Who reads it | Edge created |
| --- | --- | --- |
| `$this->importer->import_asset()` | resolver | `calls` · 0.90 (receiver type stated) |
| `\Acme\Util\slugify()` | resolver | `calls` · 1.00 (fully qualified) |
| `use Acme\Importer; new Importer()` | resolver | `new` · 0.95 (import binding) |
| `class A extends B` | resolver | `extends` |
| `add_action('save_post', $cb, 20)` | WordPress pack | hook → `listens` (p20) → `$cb` |
| `do_action('acme_imported')` | WordPress pack | function → `fires` → hook |
| `update_post_meta($id, '_acme_id')` | WordPress pack | function → `writes` → meta key |
| `apiFetch({ path: '/acme/v1/x' })` | hop linker | JS → `calls_route` → PHP callback |
| `frappe.call('app.api.sync')` | hop linker | JS → `calls_method` → Python function |
| `hooks.py`: `doc_events` | Frappe pack | DocType → `doc_event` → handler |
| An entry point and what it reaches | flow layer | `step_of`, `member_of` (clusters) |

Edges under 0.5 confidence are kept as labelled candidate lists and are not followed by default.

### How the graph is built

References become edges once resolved; packs add entities and hops. The rounded boxes are tables in `.saguri/graph.sqlite`.

```mermaid
flowchart LR
  SRC["Source files<br/>PHP, JS/TS, Python, JSON config"] --> P["Parse (Tree-sitter)<br/>symbols, scopes, bindings, every ref"]
  P --> R["Resolve<br/>each ref gets a target and a confidence"]
  R --> ED(["edges<br/>type, confidence, call sites"])
  P --> SY(["symbols<br/>nodes: code things, with doc summaries"])
  R -. "no target" .-> U["Unresolved refs<br/>kept with a tier label, never guessed"]
  SY -- "literal arguments" --> FP["Framework packs (WordPress, Frappe, config)<br/>add entities + hop edges: hooks, REST, frappe.call, cron"]
  FP --> EN(["entities<br/>hooks, routes, options, DocTypes"])
  FP --> ED
```

## Data model

Nodes are **symbols** and named framework entities, never files. A file is only a container. Each repository has one SQLite file, `.saguri/graph.sqlite`.

**Node kinds.** Code: function, method, class, interface, trait, enum, constant, property, module. WordPress: hook, post type, taxonomy, REST route, block, shortcode, CLI command, cron event, option, transient, meta key, script or style handle, capability, table. Frappe: DocType, field, whitelisted method, doc_event, scheduled job, patch, fixture. Literals: header name, API host. Config: package `name@version`, CI workflow, dependabot, phpunit, wp-env.

**Edge kinds.** `calls`, `new`, `extends`, `implements`, `uses_trait`, `imports`, `registers`, `fires` and `listens` (with priority), `dispatches`, `reads` and `writes` (meta, options, tables, DocTypes), `calls_api`, `enqueues`, `depends_on`, `links_to` (DocType Link), `step_of`, `member_of`. The vocabulary is registered by packs, so a new kind needs no migration.

**Every node carries** its path, line range and the file's content hash.

**Stable IDs.** A symbol ID is `hash(lang + path + qname + ordinal)`, so it survives body edits, edits above the symbol, reformatting and moves within a file. Moving a declaration to another file changes its ID; there is no rename map.

## Resolution

Resolution links every reference to the symbol it means, using the strongest evidence the source states. It runs as SQL, one file's references at a time, so memory stays flat regardless of repo size. Each rung only touches rows still unresolved, so a stronger answer is never overwritten.

| Confidence | Evidence |
| --- | --- |
| 1.00 | Qualified in source: `\Foo\bar()`. A PHP class named in `extends`, `implements`, a trait `use` or `new` without an import is qualified by the current namespace, as PHP does |
| 0.95 | A binding in the enclosing scope chain: `use`, `import`, parameter type, `self`. The import resolves to the file it names |
| 0.92 | A declaration in the enclosing scope chain |
| 0.90 | A receiver with a stated type: type hint, `@param`, `new`, property type, `@var`, `instanceof` guard, typed global (read through `global $x` or `$GLOBALS['x']`) |
| 0.89 | A receiver that is a call, typed by its return type |
| 0.88 / 0.86 | A member inherited from an ancestor |
| 0.87 | A receiver that names a class outright (`Foo::bar()`) |
| 0.80 / 0.70 | Declared in the same file (right kind / any kind) |
| 0.60 / 0.45 | Globally unique name (right kind / any kind) |
| 0.25 | Ambiguous: best candidate plus the full list in meta. Not treated as an answer |

**Calls on the current object also reach the overrides.** `$this->m()` and `static::m()` in PHP, `this.m()` in JS/TS and `self.m()` in Python name the object's runtime class, not the class the code is written in. Such a call keeps its ladder answer (usually the base declaration at 0.90) and also gets a `calls` edge to every override of `m` in a descendant class, at 0.70 with `meta.dispatch = "override"`. An abstract controller's constructor calling `$this->register_routes()` therefore shows up as a caller of each subclass's `register_routes`, and `trace`, `impact`, `path` and flows continue through it. The edge sits below every rung that names its target and above the 0.5 default floor, so a stricter `--min-confidence` drops it. `self::m()` and `parent::m()` name a fixed class and never dispatch, and neither does a call bound to a private method of the class it is written in (PHP `private`, JS `#name`, Python `__name`), except PHP's late-bound `static::m()`, which PHP looks up on the runtime class. Only hierarchy links resolved at 0.5 or above are followed, so a parent picked from same-named candidates never produces one. A stronger edge between the same pair is left alone; a weaker name-rung guess at one of the overrides is raised to this tier and marked.

**Constructing a class runs its constructor.** A construction resolved to a class (`new X`, or calling a Python class) also gets a `calls` edge, at the construction's confidence, to the constructor `X` declares or else the nearest one an ancestor declares (`__construct`, `constructor`, `__init__`, marked by the packs). A PHP trait's constructor runs ahead of the parent's, and an interface's never runs. When two branches of a multiple-inheritance hierarchy each offer one, none is chosen, since method-resolution order decides. A trace from `new ExampleController()` therefore reaches the abstract base's `__construct` and, through dispatch, the subclass's `register_routes`.

**A loader's list of classes is a list of references.** In PHP, `foreach ( self::MODULES as $class_name ) { new $class_name(); }`, where `MODULES` is a constant of the same class holding `Foo::class` entries, records a construction of each listed class at the `new`, with `meta.classList`. Keyed entries (`'mailer' => Mailer::class`) count, and names resolve against the namespace and imports (including an aliased prefix such as `Mods\One::class`) as PHP would. `$class_name::instance()` likewise becomes a call on each listed class. `static::` and an inline `[ Foo::class, ... ]` literal work the same way. A list in another class, a loop that reassigns its variable, and a closure or nested loop that rebinds it are left alone.

**It abstains when a guess would be wrong.** Bare function and type names in ES modules and Python modules do not become trusted cross-module links without import evidence. An import of another package is recorded as external. A receiver whose stated type lacks the member, a call on a runtime global (`Math`, `$`, `_`), a call on a global variable the repository never assigns (`global $db; $db->query()`, `$GLOBALS['db']->query()` or a PHP `$db->query()` at file level, with no write to `$db` anywhere; any assignment, reference assignment, destructuring or loop variable counts as a write), a language builtin (`substr`, `len`) and a cross-language name match all stay unresolved instead of being guessed. A global is typed when every statement in the repository names one class for it: a `new` assigned in a function that declares it `global`, or at the top level of a file. A write through `$GLOBALS['x']` counts as an assignment but types only `$GLOBALS['x']` in the scope that wrote it. Script files share one global namespace per language group; a module's globals (a Python `global`) are its own top level. A global the repository assigns without a readable type (a factory call, `$this`, two classes that disagree) keeps the name rungs, as do untyped parameters and locals: refusing those for every untyped receiver loses more correct edges than it removes.

**Tie-breaks and inference.** Argument count only breaks ties inside an ambiguous rung. Typed rungs run to a fixpoint (up to 4 rounds) so a fluent chain resolves one link per round. Inferred types live in a temp table and never in `bindings`, so inference does not persist history-dependent binding state. A name assigned two different types in one scope is treated as untyped.

**Unresolved references are classified, not hidden.** Each one lands in a tier: language builtin, runtime or external, platform, into a dependency, declared nowhere here, or unknown. Builtin lists are generated from the real PHP, Python and JS runtimes at development time and checked in.

**Platform calls end at a leaf.** A plugin or theme is usually indexed without WordPress beside it, so `esc_html()` or `new WP_Error()` has no declaration here. The WordPress pack ships a names-only catalog of core's functions and classes, generated from `php-stubs/wordpress-stubs` (MIT, version and commit recorded in `packs/wordpress/src/core-declarations.json`; regenerate with `scripts/gen-platform-catalog.ts`). A reference still unresolved after every rung, whose name core declares, lands in the `platform` tier and gets a `platform` edge to a leaf `platform:wordpress:<name>`. A bare call, `new`, `extends` or a static call on a core class matches; a namespace-qualified name or a call on a variable does not. The repository's own declaration of a name always wins, and a bare call to a core function is no longer guessed as a local method of the same name. The catalog applies only when the index calls a WordPress hook or registration function and declares fewer than half of core's functions, so WordPress itself and PHP code for other frameworks are unaffected. Platform edges are not control edges: flows, clusters and first-party counts ignore them.

## Call stack linking

A call stack is a chain of edges, each with its own confidence. Saguri treats framework dispatch as a hop like any call, so a trace keeps going where grep loses the trail: at `do_action('x')`, at `apiFetch('/route')`, at `frappe.call('a.b.c')`.

| From | Hop | To |
| --- | --- | --- |
| Direct call, `new`, static call | `calls` | The resolved symbol, at its ladder confidence |
| `do_action('save_post')`, `apply_filters(...)` | `fires` to `listens` | Every registered callback, in priority order. Pattern names like `save_post_{$type}` match at reduced confidence |
| JS `apiFetch({ path: '/acme/v1/x' })` | `calls_route` | The `register_rest_route` callback, across languages |
| JS `frappe.call('app.api.sync')` | `calls_method` | The `@frappe.whitelist` function |
| `doc.save()` on a known DocType | `doc_event` | `hooks.py` doc_events handlers and controller methods |
| `wp_schedule_event(..., 'acme_sync')` | `schedules` | Listeners of that cron hook |
| Call on an untyped receiver | candidate list | Shown labelled, not followed by default (confidence below 0.5) |

**Commands.**

- `sgr trace <symbol>` walks callees downward. `--up` walks callers upward to the entry points that reach the symbol. A downward trace also lists `registrations`: the hook callbacks that traced first-party code adds or removes. Registering a callback is not a call, so it is not a hop, but "what does this set up" is part of what happens when the code runs. `sgr refs <symbol> --callees` returns the same list for one symbol. Both read edges whose kind a pack mapped to the `listens` or `removes` role.
- `sgr path <a> <b>` returns the highest-confidence chain between two symbols.
- Both use a breadth-first search with a visited set, depth and fan-out caps, and the product of hop confidences along each path. They stop at `platform` and `third_party` code and show it as a leaf. `trace` and `refs --callees` also end at platform catalog leaves (listed under `(platform wordpress, not in this index)`), after the repository's own callees; leaves have their own node budget, and `--provenance first_party` drops them.

Text output is a flat list of the symbols and framework nodes the trace reached, grouped by file with the path printed once. It does not show the edge type, confidence or parent of each hop. On the WordPress demo:

```
$ sgr trace save_invoice --repo demos/wordpress
plugin.php
  6 function save_invoice id=419e467d
  11 function notify_accounting id=b31e1b8d

  0 action invoice_saved id=e76cf8a1
```

To see how each node was reached, use `--compact` or `--json`. Each row then carries `depth`, `parent` (the node it was reached from), `via` (the edge type, here `wp:fires` and then `wp:dispatches`) and `confidence` (the product of hop confidences, 0.9 for `notify_accounting` here). The tree can be rebuilt from `parent`.

## Doc comment summaries

A symbol's summary is the doc comment its author wrote. If there is no doc comment, there is no summary, and Saguri never generates one.

| Language | Doc comment read | Fields stored |
| --- | --- | --- |
| PHP | PHPDoc `/** */` above functions, classes and properties, and WordPress hook docblocks above `do_action` / `apply_filters` | Summary, description, `@param`, `@return`, `@throws`, `@since`, `@deprecated`, `@see` |
| JS / TS | JSDoc and TSDoc, including on `export const fn = () =>` and object-literal members | Summary, `@param`, `@returns`, `@throws`, `@deprecated`, `@example`, `@type` |
| Python | The docstring of a module, class or function (Google, NumPy or reST style) | Summary, Args, Returns, Raises |
| Frappe | `description` in DocType and field JSON | DocType and field summaries |

- **Summary** is the comment's first sentence (up to about 140 characters), with tags and markup stripped.
- **Drift flag.** When a comment's `@param` names don't match the signature, the symbol is flagged `doc_drift` so an agent knows the comment may be stale.
- **Types feed resolution.** `@param`, `@var`, `@return` and `@type` give the resolver stated types.
- **Searchable.** Summaries are in the FTS5 index, so `sgr brief "notify accounting when an invoice is saved"` matches the author's own words as well as identifiers.

## Execution clusters

Saguri groups code in two ways. **Flow families** gather code paths that do the same kind of work, wherever they live: "where else do we do this?". **Communities** gather symbols that call each other heavily and touch the same entities: "what are the parts of this codebase?". Both are computed and deterministic. Flows reuse unaffected reachability; clustering rebuilds when requested.

1. **Entry points** come from packs: hook listeners, REST callbacks, WP-CLI commands, cron events, shortcodes, block render callbacks, `wp_ajax_*` handlers, whitelisted methods, doc_events, scheduled jobs, patches, JS event handlers and exported entry functions.
2. **Flows.** From each entry point, a forward trace over edges with confidence of at least 0.5, to depth 8. The trace is stored as `flow_steps`.
3. **Execution signature.** Each flow becomes a weighted set of tokens: the first-party symbols it reaches (weight 1), directed control edges between successive trace depths (2), its concrete effects such as `writes:meta:_acme_asset_id`, `fires:acme_asset_imported` or `calls_api:<host>` (4), and the named hook, route or command that triggers its entry (4). Each weight is then scaled by inverse document frequency among flows of the same entry kind, so common evidence counts for little. Entry kind is a gate, not a token: only flows of the same kind are compared.
4. **Flow families.** Candidate families come from an inverted index over a weighted prefix of each family's first member's tokens. The prefix is long enough that no qualifying match can be missed. Exact weighted Jaccard then decides: at least 0.65 by default, or 0.8 when either signature has three or fewer tokens, with at least two shared tokens of which one is a symbol. Fully owned flows in different plugin or theme units never match. Families use deterministic greedy complete linkage: a flow joins the qualifying family with the highest minimum pairwise score, every pair in a family must qualify, and a family is capped at 100 flows.
5. **Communities.** Louvain (`graphology-communities-louvain`) over the symbol graph, with edges weighted by kind and confidence. A seeded random generator and fixed insertion order make it deterministic. A post-pass splits any community that is internally disconnected. A second post-pass folds singleton communities into the nearest community, because symbols nothing calls (unused methods, constants, module-level variables) are isolated in the edge graph and would otherwise each form a community of one. A singleton with edges joins the neighbouring community with the largest summed edge weight; an isolated symbol joins the community of its nearest enclosing symbol in the scope tree (a method follows its class, a local follows its function); an isolated top-level symbol joins the community holding most symbols of its file, or else groups with the file's other isolated top-level symbols. Every choice is made against the pre-fold communities, with ties broken by the smallest member ID, so the result does not depend on visit order. Only a file with a single isolated symbol and no other community keeps a singleton.
6. **Labels** are short tags from identifier tokens (TF-IDF) and the dominant hook or entity, for example `invoice save · invoice status · accounting api`. They are tags, not summaries.
7. **Canonical IDs.** Hash sorted membership, kind and flow identity. Body-only edits retain IDs; membership changes may change IDs. IDs do not depend on prior indexes.

**Truncation and fingerprints.** Each stored flow keeps diagnostics for the depth, fan-out and node caps it hit. `status` aggregates them with the affected entries and flows and the omitted expansions. Cycles, missing endpoints and rejected low-confidence candidates do not count as truncated expansions. Bounded steps affect family signatures, membership and fingerprints; communities use direct graph edges and are unaffected. A cluster fingerprint hashes member IDs and their source-span hashes, so it changes with code and membership but not with documentation-only edits, effects, tags or source coordinates.

`sgr flow` lists stored flows, and `sgr flow --symbol <entry> --compact` (or `--json`) shows the steps of the flows starting at one entry point, with depth and confidence; the plain-text output prints only the flow IDs. There is no `--families` option; families and communities are stored in the graph's `clusters`, `cluster_members` and `cluster_quality` tables.

## Language and framework packs

All language and framework knowledge lives in `packs/`. Core, parse and resolve never name a framework, and a CI check fails the build if they do. Adding a pack touches only `packs/<name>/` plus one registry line. A pack can contribute grammars, config resolvers, readers for non-source files, node and edge kinds, entry points, hop rules and graph-to-graph passes.

| Pack | What it understands |
| --- | --- |
| PHP | Namespaces, `use`, traits, anonymous classes, docblock types, Composer PSR-4 and classmap, a stub vs a real function of the same name |
| JS / TS | ES modules and CommonJS, barrels followed to the declaring file, `tsconfig` path aliases, workspace packages via `package.json` exports, object-literal members, JSX elements as calls |
| Python | Packages, relative imports, `__init__.py` roots, third-party imports as dependencies |
| WordPress | Hooks (`add_action`, `add_filter`, `do_action`, `apply_filters` and variants, `remove_*`) with priority, all callback forms, and pattern names. A name written as a constant (`self::HOOK`, `static::HOOK`, `parent::HOOK`, `Foo::HOOK`, a namespace `const` or a `define()`d name) is folded to its value when that value is one string literal, wherever it is declared. Names resolve as PHP resolves them: through `use const`, namespace aliases and grouped `use A\{B, C as D}` imports, `self`/`static`/`parent` in any letter case, `self::` and `parent::` in a trait method in each class that uses the trait (folded only when those classes agree), with a global fallback only when no namespaced constant of that name is declared, class names case-insensitively, `parent::` from the extended class, constants of used traits (nested ones too) ahead of inherited ones, and only calls to the builtin `define()` (an explicit `\define()` always counts). A competing definition whose value cannot be read blocks the fold. `static::` edges carry confidence 0.9 because a subclass may redeclare the constant. The same folding applies to option, meta, cron, route and handle names. `$this->name` folds to the string default its class (or a parent or used trait) declares, unless the class or an ancestor reassigns it with `$this->name = ...`; it carries confidence 0.9, like `static::`. A string concatenation (`$this->namespace . '/v' . $this->version`) folds when every piece does. Post types, taxonomies, REST routes (one entity per route: namespace and path joined, from a single option set or a list of them; every `callback` and `permission_callback` linked, in any callback form the hook graph accepts, `[ $this, 'method' ]` included; a namespace or path with pieces that cannot be read is kept as a `*` pattern route that still matches `apiFetch` paths at reduced confidence), `block.json` blocks, shortcodes and block render callbacks (resolved like hook callbacks), WP-CLI commands, cron events, options, transients, meta keys, capabilities, script and style handles with dependencies, `$wpdb` tables, template hierarchy, `theme.json`. `@wordpress/*` imports, `apiFetch` paths, header names, API hosts, `serialize_block` |
| Frappe | `hooks.py` read as data: doc_events (including `*`), scheduler events, `override_*`, `extend_doctype_class`, fixtures, permissions, `doctype_js`, website routes. DocType JSON with fields and Link, Table and Dynamic Link edges. Controllers by convention, `@frappe.whitelist` methods and their JS callers (`frappe.call`, `frm.call`), client scripts, patches, `frappe.db` and `frappe.qb` access, override chains across apps |
| Config | CI workflows, dependabot, phpunit, wp-env, Composer and npm manifests, vendored plugins as `name@version` package nodes |

Core WordPress hooks come from a bundled catalog generated from `johnbillion/wp-hooks`, so edges into core are typed without indexing WordPress itself.

The config pack keeps declared dependency ranges apart from resolved versions in dependency-edge metadata. It reads npm lockfile v1 nested dependencies, v2/v3 package maps, scoped packages, aliases and workspace links, and Composer runtime and development packages. An invalid manifest produces a structured, redacted diagnostic that stays until the pass runs again.

To extract literals (option names, meta keys, cron events, tables), the WordPress pack matches known WordPress API calls in the syntax tree and reads their literal arguments.

## Quality and accuracy gates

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

**Agent benchmark.** Saguri claims lower cost per correct answer only where a controlled benchmark shows it. The benchmark has five arms: no tool, grep-only, Saguri with the skill, Saguri with skill and hook, and a competitor. Each task runs 5 times, results get paired confidence intervals, and lexical tasks where grep should win are published too.

## Limits and blind spots

Saguri states what it can't see; it never hides it. `sgr status` and the visualizer's blind-spot view list each case by tier.

| Case | How Saguri handles it |
| --- | --- |
| Wiring stored in the database: active plugins, ACF or CPT UI post types, shortcodes inside `post_content`, Frappe Client Scripts, Server Scripts, Custom Fields, Property Setters, Workflows | Edges carry a `condition`, or the case is listed as a blind spot. Fixtures committed to the repo reduce it |
| Fully dynamic names: `$fn()`, `do_action($var)`, a constant whose value is concatenated (`self::PREFIX . '_x'`), not a string, or defined more than once with different or unreadable values, `frappe.get_attr(name)`, dynamic DocType names, computed `require` paths, `spl_autoload_register` | Recorded as unresolved with candidates, never guessed |
| A call on an untyped receiver | Labelled candidate list at confidence 0.25, not followed by default |
| A class extending a dependency's class | Inherited members abstain, because the ancestor isn't in the index |
| A call on an object typed as a base class or interface (`$controller->register_routes()` with `$controller: Base`) | Resolves to the declaration only. Override dispatch covers calls on the current object (`$this`, `static`, `this`, `self`) |
| A loader whose class list is a property, a local variable or another class's constant | The loop's `new $class` stays unresolved |
| Flow-sensitive types | A stated type holds for its whole scope. `instanceof` and `isinstance` guards are the exception, and they narrow a block |
| Undocumented code | No summary. Its edges still show what it does |
| Known-name or plain-text lookups | Out of scope. The skill sends these to grep |

