# Getting started

This guide installs `sgr`, indexes the bundled WordPress demo, runs the first queries against it, and sets up a coding agent to use it. It takes about fifteen minutes, most of it the first `npm ci`.

## Prerequisites

- **Node 24 or newer** and npm. Check with `node -v`.
- **Git**, with access to the private `rtCamp/saguri` repository over SSH or authenticated HTTPS.
- On a platform without a prebuilt Tree-sitter binding, a C/C++ compiler toolchain, so npm can build the native grammars.

## 1. Install

An installable `@rtcamp/saguri` package is in preparation. Until it ships, install from a Git checkout:

```sh
git clone https://github.com/rtCamp/saguri.git
cd saguri
sh scripts/install.sh
```

`scripts/install.sh` runs `npm ci`, compiles the workspace into `dist/`, and installs its production dependencies inside `dist/`. Third-party packages come from npm during this step; indexing and queries run locally afterwards.

npm may warn that Tree-sitter install scripts are not covered by `allowScripts`. The `doctor` check below is the real installation test.

Put `sgr` on your PATH with a user-local link into the checkout:

```sh
chmod +x dist/packages/cli/src/bin.js
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/dist/packages/cli/src/bin.js" "$HOME/.local/bin/sgr"
export PATH="$HOME/.local/bin:$PATH"   # add this line to your shell startup file too
```

Keep the checkout where it is; the link points into it. If `$HOME/.local/bin/sgr` already exists, check what it points to before replacing it.

Check the installation:

```sh
sgr version
sgr doctor
```

`doctor` prints one `ok` line each for the runtime, SQLite, schema migrations, tables and the pack registry (six packs). Any line that is not `ok` names the failing check.

## 2. Index a project

Copy the WordPress demo somewhere outside the checkout so the index does not land in the Saguri repository, then index it:

```sh
cp -R demos/wordpress /tmp/saguri-demo
sgr index /tmp/saguri-demo
```

Indexing discovers files, parses them, resolves references, applies the WordPress, Frappe and config passes, builds flows and clusters, and writes everything to `/tmp/saguri-demo/.saguri/graph.sqlite`. It prints a JSON report; before trusting an index, check that `status` is `"ok"`, `failed` is empty and `truncated` is `false`.

Run `sgr index` again whenever the code changes. Later runs reuse unchanged files, and a run with nothing changed skips graph writes. Saguri never watches files or fetches commits on its own.

For your own projects, run the same command on the repository root. If bundled plugins or themes dominate a WordPress repository, skip them with `.saguri.json` rules first; see [Ownership and source identity](consumer-guide.md#ownership-and-source-identity).

## 3. Ask the first questions

Find code for a task when you do not know the names yet:

```sh
sgr brief invoice --repo /tmp/saguri-demo
```

`brief` returns the matching symbols with their doc summaries and, for small declarations, numbered source. Each result carries a short `id=` you can reuse in later commands.

Follow a call path across languages and framework dispatch:

```sh
sgr path submitInvoice notify_accounting --repo /tmp/saguri-demo
```

```
  function submitInvoice invoice.js:3 id=33e5370a
  -wordpress:calls_route 0.95-> function invoice_endpoint plugin.php:15 id=eb9a1074
  -calls 0.87-> function save_invoice plugin.php:6 id=419e467d
  -wp:fires 0.87-> action invoice_saved id=e76cf8a1
  -wp:dispatches 0.79-> function notify_accounting plugin.php:11 id=b31e1b8d
```

The JavaScript `apiFetch` call reaches the PHP REST callback, which fires the `invoice_saved` action, which dispatches to its listener. Each hop shows its edge kind and confidence.

See who fires and who listens to a hook:

```sh
sgr hook invoice_saved --repo /tmp/saguri-demo
```

A few more to try:

```sh
sgr show save_invoice --body --repo /tmp/saguri-demo        # one symbol, with its body
sgr refs save_invoice --callers --repo /tmp/saguri-demo     # who calls it, with call sites
sgr impact notify_accounting --repo /tmp/saguri-demo        # what reaches it
sgr entity --kind meta --repo /tmp/saguri-demo              # framework facts
sgr status --repo /tmp/saguri-demo --verify                 # is the index current?
```

Add `--json` for full records or `--compact` for structured, de-duplicated rows. `--budget <tokens>` caps the response; a truncated result prints a cursor to continue with `--cursor`. A missing edge does not prove a call cannot happen: dynamic names stay unresolved.

## 4. Set up a coding agent

```sh
sgr install /path/to/project
```

This writes the Saguri skill to `.claude/skills/saguri/` and `.agents/saguri/`, adds a marked block to `CLAUDE.md` (or `AGENTS.md` when there is no `CLAUDE.md`), and adds a Claude Code prompt hook in `.claude/settings.json` that points structural questions at `sgr`. The agent needs `sgr` on its PATH.

- `--no-skill`, `--no-instructions` and `--no-hook` skip a part.
- `--pre-tool` also nudges broad searches toward `sgr`.
- Edited files are backed up next to themselves as `*.saguri.bak`.

To remove only what `install` added:

```sh
sgr uninstall /path/to/project
```

## 5. Keep it up to date

From the Saguri checkout:

```sh
git pull --ff-only
sh scripts/install.sh
sgr doctor
```

Then reindex your projects. For a reproducible service install, check out a reviewed commit or release tag before running the installer and record `git rev-parse HEAD`; older builds refuse a newer database schema.

## Next steps

- [Usage guide](consumer-guide.md): every command and option, ownership rules, Consumer export and troubleshooting.
- [Demo walkthrough](demo.md): the full WordPress and Frappe demos.
- [How Saguri works](how-saguri-works.md): the pipeline, resolution, flows and known blind spots.
