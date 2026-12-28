# How Saguri works

Saguri reads your repository, works out what every name in the code refers to, and stores the result as a graph in one file, `.saguri/graph.sqlite`. Commands like `trace` and `path` walk that graph instead of reading files. This page covers how the graph is built, how far to trust it and what it can't see. Contributors can find the detailed rules in [`ARCHITECTURE.md`](../ARCHITECTURE.md).

- **No AI in the graph.** Every node and edge comes from source code and config files. No language model or embeddings are used to index or answer.
- **Every link has a confidence.** When Saguri isn't sure, it says so instead of guessing.
- **Same code, same answers.** Results don't depend on what was indexed before.
- **Freshness is explicit.** Run `sgr index` after changes; `sgr status` tells you when the index is behind.

## Indexing

`sgr index` runs these steps. Only changed files are parsed again, so reindexing after an edit takes seconds.

1. **Find files** with `git ls-files`, and label each one: your code, platform, third-party, generated or test.
2. **Hide secrets.** Anything that looks like a credential is replaced with a fingerprint before it's stored.
3. **Parse** each file with Tree-sitter: functions, classes, calls, imports, doc comments.
4. **Resolve** each reference to what it names, with a confidence.
5. **Apply framework packs:** WordPress hooks and REST routes, Frappe DocTypes and events, and the links between them.
6. **Build flows and clusters:** what runs from each entry point, and which code belongs together.
7. **Build the search index.**

## The graph

A node is a code symbol (a function, class or method) or a framework thing (a hook, route, option or DocType). Files are only containers. An edge says how two nodes connect, and carries its confidence and the lines where the connection happens.

```mermaid
flowchart LR
  S["<b>Node: a code symbol</b><br/><i>Importer::import_asset</i><br/>kind, name, language<br/>path + line range<br/>signature<br/>doc summary"]
  H["<b>Node: another code symbol</b><br/><i>Http::fetch</i><br/>kind, name, language<br/>path + line range<br/>signature<br/>doc summary"]
  S -- "calls" --> H
  E["<b>Edge: a connection</b><br/>type: calls<br/>confidence: 0.90<br/>evidence: receiver type stated<br/>sites: importer.php:131, :144"]
  S ~~~ E ~~~ H
```

Every edge comes from something written in the code:

| What the code says | Edge |
| --- | --- |
| `$this->importer->import_asset()` | `calls`, 0.90 (receiver type stated) |
| `\Acme\Util\slugify()` | `calls`, 1.00 (fully qualified) |
| `add_action('save_post', $cb, 20)` | hook `listens` to `$cb`, priority 20 |
| `do_action('acme_imported')` | function `fires` hook |
| `update_post_meta($id, '_acme_id')` | function `writes` meta key |
| `apiFetch({ path: '/acme/v1/x' })` | JS `calls_route` to the PHP callback |
| `frappe.call('app.api.sync')` | JS `calls_method` to the Python function |
| `hooks.py` `doc_events` | DocType `doc_event` to its handler |

How the pieces fit together:

```mermaid
flowchart LR
  SRC["Source files<br/>PHP, JS/TS, Python, JSON config"] --> P["Parse<br/>symbols and references"]
  P --> R["Resolve<br/>each reference gets a target and a confidence"]
  R --> ED(["edges"])
  P --> SY(["symbols"])
  R -. "no target" .-> U["Unresolved<br/>labelled, never guessed"]
  SY --> FP["Framework packs<br/>WordPress, Frappe, config"]
  FP --> EN(["hooks, routes, options, DocTypes"])
  FP --> ED
```

## Resolution

Saguri links each reference using the strongest evidence the code gives:

| Confidence | Evidence |
| --- | --- |
| 1.00 | Fully qualified in the source: `\Foo\bar()` |
| 0.95 | An import, parameter type or `self` in scope |
| 0.90 | A variable with a stated type: type hint, `@param`, `new`, `@var` |
| 0.87 | A class named outright: `Foo::bar()` |
| 0.70 | A call on `$this` or `this` that a subclass overrides |
| 0.80 to 0.45 | A matching name in the same file, or a name unique in the repository |
| 0.25 | Ambiguous: a list of candidates, not an answer |

- **Only links at 0.5 or above are followed by default.** Lower ones are shown as labelled candidates. `--min-confidence` changes the cut-off.
- **Saguri doesn't guess when a guess would be wrong.** Builtins (`substr`, `len`), runtime globals (`Math`, `$`), names imported from other packages and same-name matches across languages stay unresolved.
- **WordPress core calls end at a leaf.** When a plugin is indexed without WordPress beside it, calls like `esc_html()` are matched against a bundled list of core functions and shown as `platform` leaves.

## Following calls across frameworks

A trace treats framework dispatch like a normal call, so it keeps going where text search loses the trail:

| From | To |
| --- | --- |
| `do_action('save_post')`, `apply_filters(...)` | every registered callback, in priority order |
| JS `apiFetch({ path: '/acme/v1/x' })` | the `register_rest_route` callback in PHP |
| JS `frappe.call('app.api.sync')` | the `@frappe.whitelist` Python function |
| `doc.save()` on a known DocType | its `hooks.py` doc_events handlers |
| `wp_schedule_event(..., 'acme_sync')` | the listeners of that cron hook |

`sgr trace` walks down from a symbol (`--up` walks up to its callers), and `sgr path` finds the strongest chain between two symbols. Both stop at third-party and platform code. [Commands](commands.md#trace) shows the output.

## Doc comments

A symbol's summary is the first sentence of the doc comment its author wrote: PHPDoc, JSDoc or TSDoc, Python docstrings, or Frappe field descriptions. With no doc comment there is no summary; Saguri never writes one. Summaries are searchable, so `sgr brief` matches your words as well as identifiers. When a comment's `@param` names no longer match the signature, the symbol is flagged `doc_drift`.

## Flows and clusters

- **Flows.** Saguri traces forward from every entry point (hook listeners, REST callbacks, CLI commands, cron events, whitelisted methods, doc events and more) and stores what each one reaches. `sgr flow` lists them.
- **Flow families** group flows that do the same kind of work wherever they live: "where else do we do this?"
- **Communities** group code that mostly calls itself: "what are the parts of this codebase?"

Clusters get short labels from identifiers and hooks, such as `invoice save · accounting api`. The visualizer (`sgr viz`) shows them.

## Language and framework packs

All language and framework knowledge lives in packs, so adding a framework never touches the core.

| Pack | What it understands |
| --- | --- |
| PHP | Namespaces, `use`, traits, docblock types, Composer autoloading, and shared `get_instance()` methods, followed to the constructor of the class they are called on |
| JS / TS | ES modules and CommonJS, re-exports, `tsconfig` path aliases, workspace packages, JSX |
| Python | Packages, relative imports, third-party imports as dependencies |
| WordPress | Hooks with priorities (including names written as constants), REST routes, post types, taxonomies, blocks, shortcodes, WP-CLI commands, cron events, options, meta keys, script handles, `$wpdb` tables, `theme.json` |
| Frappe | `hooks.py`, DocTypes with their fields and links, controllers and their lifecycle methods, whitelisted methods and their JS and React callers, background jobs, realtime events, client scripts, patches |
| Config | CI workflows, Composer and npm manifests, vendored plugins as packages |

[WordPress and Frappe](wordpress-and-frappe.md) shows these packs on the demos.

## Limits and blind spots

Saguri tells you what it can't see instead of hiding it. `sgr status` and the visualizer's blind-spot view list each case.

| Case | What Saguri does |
| --- | --- |
| Wiring stored in the database: active plugins, ACF or CPT UI post types, shortcodes inside post content, Frappe Client Scripts, Server Scripts, Custom Fields, Workflows | Marks the edge as conditional, or lists it as a blind spot |
| Names built at runtime: `$fn()`, `do_action($var)`, `frappe.get_attr(name)`, computed `require` paths | Records the reference as unresolved, with candidates |
| A call on an untyped variable | Shows a labelled candidate list, not followed by default |
| A class extending a class from a dependency | Inherited members stay unresolved, because the parent isn't indexed |
| A call on a base class or interface type (`$controller->register_routes()` with `$controller: Base`) | Resolves to the base declaration only |
| Types that change within a function | A stated type holds for its whole scope, except inside `instanceof` and `isinstance` checks |
| Undocumented code | No summary, but its edges still show what it does |
| Plain-text lookups | Out of scope: the skill sends these to grep |
