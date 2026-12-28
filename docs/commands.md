# Commands

Every command and its options. `sgr help` prints the same list. Examples use the [WordPress demo](getting-started.md#2-index-the-demo).

## Which command answers which question

| You want to know | Use |
| --- | --- |
| Where does this feature live? (name unknown) | [`brief "<task>"`](#brief) |
| What does this function do? | [`show <symbol> --body`](#show) |
| One literal or branch inside a large function | [`source <symbol> --find "a\|b"`](#source) |
| Who calls it, what does it call? | [`refs <symbol> --callers`](#refs) / `--callees` |
| What happens when it runs? | [`trace <symbol>`](#trace), [`flow --symbol <entry>`](#flow) |
| How does A reach B, including hooks and REST? | [`path <from> <to>`](#path) |
| What could break if I change it? | [`impact <symbol>`](#impact) |
| Who fires or listens to a hook? | [`hook <name>`](#hook) |
| Which post types, routes, DocTypes, options…? | [`entity --kind <kind>`](#entity) |
| Is the index current? | [`status --verify`](#status) |

## Options every query accepts

| Option | Effect |
| --- | --- |
| `--repo <path>` | The indexed project. Defaults to the current directory |
| `--json` | Full records, including documentation fields |
| `--compact` | Structured rows with repeated fields stored once; best for `refs`, `trace`, `path`, `hook` and `flow` |
| `--budget <tokens>` | Cap the response at roughly this many tokens |
| `--cursor <value>` | Continue a truncated result from the cursor it printed |
| `--format mermaid` | Draw the result as a diagram, for `path`, `trace`, `impact` and `flow`. See [Diagrams](#diagrams) |

Choose one of `--json`, `--compact` and `--format mermaid`. Plain text stays compact: paths print once, duplicate signatures are dropped. A symbol can be named by its name, its qualified name or the short value after `id=` in earlier output.

## Find and read code

### brief

```sh
sgr brief "<task>" [--budget n] [--limit n]
```

Start here when you don't know the names. `brief` searches names, paths, signatures and doc comments, ranks your own code first and tests second, and returns each match with its doc summary and, for small declarations, numbered source. It also pulls in one hop of callers and callees and any hooks or entities the task names.

```
$ sgr brief invoice
plugin.php
15-18 invoice_endpoint id=eb9a1074
Return invoice data to the REST client.
matched the query
15: function invoice_endpoint() {
16:     save_invoice(42);
17:     return get_option('invoice_currency', 'USD');
18: }
…
```

A prose question ranks symbols by how many of its words the symbol's own name carries, then its class, then its doc summary.

### show

```sh
sgr show <symbol> [<symbol>…] [--body]
```

One or more symbols with signature, doc summary and line range; `--body` adds the source. Batch the names you need into one call.

```
$ sgr show save_invoice --body
plugin.php:6-9 save_invoice id=419e467d
Save an invoice and notify its listeners.
6: function save_invoice($id) {
7:     update_post_meta($id, 'invoice_status', 'saved');
8:     do_action('invoice_saved', $id);
9: }
```

A declaration too large to print returns an outline of its branches, exits and calls with line numbers instead. Pick a range from it with `source --lines`.

### source

```sh
sgr source <symbol> [--find "a|b"] [--tail] [--lines <start>-<end>] [--context n] [--budget n]
```

Part of a large declaration. `--find` returns the windows around each literal (`|` separates patterns; spaces and commas are part of a literal), `--tail` favours the final branches, and `--lines` returns a range. The default is at most 60 lines under about 800 tokens. Excerpts leave out the code around them, so read enough context to check the conditions that apply. Detected secrets are redacted.

## Follow calls

### refs

```sh
sgr refs <symbol> [--callers] [--callees] [--limit n] [--min-confidence n] [--provenance a,b]
```

Direct callers or callees, with exact `file:line` call sites.

```
$ sgr refs save_invoice --callers
plugin.php
  15 function invoice_endpoint id=eb9a1074
```

- Only edges at confidence 0.5 or above are returned by default. `--min-confidence 0.8` keeps direct, well-evidenced calls only.
- `--provenance test` shows only callers from tests; `first_party,test` combines kinds.
- A caller that reaches the symbol only through [override dispatch](how-saguri-works.md#resolution) is marked `(override dispatch, confidence=0.7)`, or `"dispatch": "override"` in `--json` and `--compact`.
- `--callees` also lists `registrations`: the hook callbacks the symbol adds or removes. See [Hook registrations](#hook-registrations).

### trace

```sh
sgr trace <symbol> [--up] [--depth n] [--fanout n] [--limit n]
```

Everything a symbol reaches, following calls and framework hops; `--up` walks callers back to the entry points instead.

```
$ sgr trace submitInvoice
invoice.js
  3 function submitInvoice id=33e5370a
plugin.php
  15 function invoice_endpoint id=eb9a1074
  6 function save_invoice id=419e467d
  11 function notify_accounting id=b31e1b8d
(platform wordpress, not in this index)
  function get_option
  function do_action
  function update_post_meta
  function wp_remote_post

  0 action invoice_saved id=e76cf8a1
Registrations: 1
  fires action invoice_saved at plugin.php:8 by save_invoice
```

Text output lists what was reached, grouped by file. To see how each node was reached, use `--compact` or `--json`: each row then carries `depth`, `parent`, `via` (the edge kind) and `confidence` (the product of hop confidences along the way). WordPress core functions end the trace as leaves under `(platform wordpress, not in this index)`; `--provenance first_party` drops them.

### path

```sh
sgr path <from> <to> [--max-depth n]
```

The most confident chain from one symbol to another, across calls, hooks, REST routes and `frappe.call`. See the example on the [home page](index.md#see-it).

### impact

```sh
sgr impact <symbol> [--depth n] [--limit n]
```

What reaches the symbol, ranked by distance and confidence: the blast radius of a change.

### flow

```sh
sgr flow [--symbol <entry>] [--limit n]
```

Stored execution flows, which Saguri builds at index time from every entry point (hook listeners, REST callbacks, CLI commands, cron events and more). `--symbol` with `--compact` or `--json` shows the steps of one entry point's flows, with depth and confidence; plain text prints only the flow IDs.

### Diagrams

`--format mermaid` prints a [Mermaid](https://mermaid.js.org/) flowchart instead of text, for `path`, `trace`, `impact` and `flow --symbol <entry>`. GitHub, GitLab and most Markdown tools draw it when you paste it into a `mermaid` code block.

```sh
sgr path submitInvoice notify_accounting --format mermaid
```

```mermaid
flowchart LR
  n0["submitInvoice<br/>invoice.js:3"]
  n1["invoice_endpoint<br/>plugin.php:15"]
  n0 -->|"wordpress:calls_route 0.95"| n1
  n2["save_invoice<br/>plugin.php:6"]
  n1 -->|"calls 0.87"| n2
  n3(["action invoice_saved"])
  n2 -->|"wp:fires 0.87"| n3
  n4["notify_accounting<br/>plugin.php:11"]
  n3 -->|"wp:dispatches 0.79"| n4
```

- Arrows point the way the code runs, so `impact` and `trace --up` lead into the symbol you asked about. Each arrow carries the edge kind and the confidence so far.
- Boxes are code, rounded boxes are framework entities such as hooks and routes, and boxes with double sides are outside the index.
- `trace`, `impact` and `flow` draw how each node was first reached, not every edge between the nodes.
- `impact` also draws overrides and subclasses, with dashed arrows. It adds the hooks in between, which the text output leaves out.
- `--budget` caps the diagram too. When something is cut, a box in the diagram says so.

## Framework facts

### hook

```sh
sgr hook <name> [--limit n]
```

Every handler, firing site and removal of a WordPress hook or Frappe doc event, in priority order.

```
$ sgr hook invoice_saved
wordpress action invoice_saved
Handlers: 1 of 1
  plugin.php:11 notify_accounting id=b31e1b8d priority=10 confidence=0.9 resolution=local
    registered at plugin.php:19 by plugin.php
Fired by: 2 of 2
  plugin.php:22 plugin.php
  plugin.php:8 save_invoice
Removals: 0
```

Hook names written as constants (`self::HOOK`, `Foo::HOOK`, `define()`) are resolved to their values. When nothing matches, `hook` prints `no hook named "<name>"` and counts the registrations whose hook name could not be read statically, with example sites to check by hand.

### entity

```sh
sgr entity [--kind <kind>] [--name <name>] [--framework <framework>] [--limit n]
```

Framework and config facts, each with the code that defines or uses it: post types, taxonomies, REST routes, blocks, shortcodes, options, meta keys, script handles, plugins and themes, DocTypes, whitelisted methods, packages and more.

```
$ sgr entity --kind meta
plugin.php
  7 meta invoice_status id=39a9e45c
    <- writes by save_invoice plugin.php:6
```

`entity --kind plugin` and `--kind theme` list the installed plugins and themes with name, version, author, path and ownership.

### Hook registrations

`refs --callees` and a downward `trace` also return `registrations`: one record per callback added to or removed from a hook. Each record has the `role` (`listens` or `removes`), the `hook` and its kind, the `callback` and where it resolved (`callbackId`, `callbackQname`, `callbackPath`, `callbackLine`, or null when it did not resolve confidently), `callbackConfidence`, `priority`, `resolution`, who registered it and where. `registrationsTotal` and `registrationsTruncated` say whether `--limit` or `--budget` cut the list. Registrations appear on the first cursor page only and take at most half of the response budget. Registering a callback is not a call, so registrations are not hops in a trace.

## Index and status

### index

```sh
sgr index <repo> [--full] [--workers n] [--no-parallel] [--no-clusters] [--clusters-only] [--canonical] [--source-sha <sha>]
```

Build or update the graph, flows and clusters. See [Indexing options](configuration.md#indexing-options).

### status

```sh
sgr status [--verify]
```

File, symbol and edge counts, unresolved references by tier, and freshness. The default reads the snapshot from the last index and checks for commits since; it does not notice uncommitted edits. `--verify` also hashes the files on disk and checks the parser version.

## Setup and maintenance

| Command | Does |
| --- | --- |
| `sgr install <repo>` / `sgr uninstall <repo>` | Add or remove agent integration; see [Coding agents](agents.md) |
| `sgr skill` | Print the generated agent skill |
| `sgr viz [--port n]` | Serve a local visualizer on port 3737: impact, call paths, hook flow, DocTypes, clusters and blind spots. It starts from one symbol and loads a capped neighbourhood, never the whole graph |
| `sgr doctor` | Check the runtime, SQLite, schema and packs |
| `sgr version` | Print the version |

## Limits

Queries are static and bounded. Names built at runtime and other dynamic behaviour can stay unresolved, so a missing edge does not prove a call cannot happen. Search covers names, paths, signatures and documentation, not every string in the code: use `source --find` for literals inside a known declaration and ordinary text search for literals elsewhere. [Limits and blind spots](how-saguri-works.md#limits-and-blind-spots) lists the cases Saguri can't see.
