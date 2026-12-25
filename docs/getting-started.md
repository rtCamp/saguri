# Getting started

This guide installs `sgr`, indexes the bundled WordPress demo, asks it a few questions and connects a coding agent. It takes about fifteen minutes.

## Prerequisites

- **Node 24 or newer** and npm. Check with `node -v`.
- **Git**, to fetch the demo.
- On a platform without prebuilt Tree-sitter bindings, a C/C++ compiler toolchain, so npm can build the native grammars.

## 1. Install

```sh
npm install -g @rtcamp/saguri
```

Install it globally, not as a project dependency: agents run `sgr` by name, so it must be on your PATH. npm may warn that Tree-sitter install scripts are not covered by `allowScripts`; the prebuilt grammars load without them.

Check the installation:

```sh
sgr version
sgr doctor
```

`doctor` prints one `ok` line each for the runtime, SQLite, schema migrations, tables and the pack registry. A line that is not `ok` names the failing check.

To run an unreleased revision instead, see [Install from a Git checkout](configuration.md#install-from-a-git-checkout).

## 2. Index the demo

The demo is a tiny WordPress plugin: a JavaScript `submitInvoice()` posts to a REST route, whose PHP callback saves the invoice and fires an `invoice_saved` action, which a listener sends to an accounting API. Copy it out of the Saguri repository and index it:

```sh
git clone --depth 1 https://github.com/rtCamp/saguri.git /tmp/saguri-source
cp -R /tmp/saguri-source/demos/wordpress /tmp/saguri-demo
cd /tmp/saguri-demo
sgr index .
```

Indexing parses every file, resolves references, applies the WordPress pass, builds flows and clusters, and writes the graph to `.saguri/graph.sqlite` inside the project. It prints a JSON report; an index is complete when `status` is `"ok"`, `failed` is empty and `truncated` is `false`.

Run `sgr index` again whenever the code changes. Later runs reuse unchanged files and only relink what changed. Saguri never watches files on its own.

## 3. Ask the first questions

Queries run against the project in the current directory, or the one named with `--repo <path>`.

**Find code when you don't know the names yet.** `brief` searches names, paths and doc comments, and shows small functions in full:

```sh
sgr brief invoice
```

```
plugin.php
15-18 invoice_endpoint id=eb9a1074
Return invoice data to the REST client.
matched the query
15: function invoice_endpoint() {
16:     save_invoice(42);
17:     return get_option('invoice_currency', 'USD');
18: }

6-9 save_invoice id=419e467d
Save an invoice and notify its listeners.
…
```

The summary lines are the authors' own doc comments. Each result carries a short `id=` you can pass to later commands.

**Follow a call across languages and hooks.** `path` finds the most confident chain between two symbols:

```sh
sgr path submitInvoice notify_accounting
```

```
  function submitInvoice invoice.js:3 id=33e5370a
  -wordpress:calls_route 0.95-> function invoice_endpoint plugin.php:15 id=eb9a1074
  -calls 0.87-> function save_invoice plugin.php:6 id=419e467d
  -wp:fires 0.87-> action invoice_saved id=e76cf8a1
  -wp:dispatches 0.79-> function notify_accounting plugin.php:11 id=b31e1b8d
```

The JavaScript call reaches the REST callback, which fires the action, which dispatches to its listener. Each hop shows its edge kind and confidence. Add `--format mermaid` to get the same path [as a diagram](commands.md#diagrams).

**See who fires and listens to a hook:**

```sh
sgr hook invoice_saved
```

```
wordpress action invoice_saved
Handlers: 1 of 1
  plugin.php:11 notify_accounting id=b31e1b8d priority=10 confidence=0.9 resolution=local
    registered at plugin.php:19 by plugin.php
Fired by: 2 of 2
  plugin.php:22 plugin.php
  plugin.php:8 save_invoice
Removals: 0
```

A few more to try:

```sh
sgr show save_invoice --body       # one symbol, with its source
sgr refs save_invoice --callers    # who calls it, with call sites
sgr impact notify_accounting       # what reaches it, so what a change could break
sgr entity --kind meta             # meta keys, and the code that writes them
sgr status --verify                # is the index current?
```

A missing edge does not prove a call can't happen: names built at runtime stay unresolved rather than guessed. [Commands](commands.md) covers every command and its options.

## 4. Connect a coding agent

```sh
sgr install /path/to/project
```

This adds the Saguri skill, a short block in `CLAUDE.md` or `AGENTS.md`, and a Claude Code prompt hook that points structural questions at `sgr`. `sgr uninstall /path/to/project` removes exactly what it added. [Coding agents](agents.md) explains each part and its options.

## Index your own project

Run the same `sgr index` on your repository root, and keep Saguri's local files out of git first:

```sh
printf '.saguri/\n*.saguri.bak\n' >> .gitignore
```

`.saguri/` holds the index and machine-specific state, and `*.saguri.bak` are the backups `install` makes of files it edits. [What to commit](agents.md#what-to-commit) lists the files that are meant to be shared.

If bundled plugins, themes or vendored code make up most of the repository, tell Saguri which code is yours first, so answers focus on it and the index stays small: see [Ownership rules](configuration.md#ownership-rules).

## Next steps

- [Commands](commands.md): every command, with examples.
- [WordPress and Frappe](wordpress-and-frappe.md): hooks, REST routes, DocTypes and the Frappe demo.
- [How Saguri works](how-saguri-works.md): resolution, confidence, flows and known blind spots.
