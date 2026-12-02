# Getting started

This guide installs `sgr`, indexes the bundled WordPress demo, runs the first queries against it, and sets up a coding agent to use it. It takes about fifteen minutes.

## Prerequisites

- **Node 24 or newer** and npm. Check with `node -v`.
- A GitHub [personal access token (classic)](https://github.com/settings/tokens) with the `read:packages` scope. Fine-grained tokens do not work with the npm registry.
- **Git**, with access to the private `rtCamp/saguri` repository, for the demo in step 2 or a checkout install.
- On a platform without a prebuilt Tree-sitter binding, a C/C++ compiler toolchain, so npm can build the native grammars.

## 1. Install

`@rtcamp/saguri` is published to rtCamp's private GitHub Packages registry. Point the `@rtcamp` scope at it and store your token once, then install globally:

```sh
npm config set @rtcamp:registry https://npm.pkg.github.com
npm config set //npm.pkg.github.com/:_authToken <your-token>
npm install -g @rtcamp/saguri
```

Install it globally rather than as a project dependency: the agent skill and instructions from step 4 tell the agent to run `sgr` by name, so it must be on PATH. Third-party packages come from npm during the install; indexing and queries run locally afterwards.

npm may warn that Tree-sitter install scripts are not covered by `allowScripts`. The prebuilt grammars load without them; the `doctor` check below is the real installation test.

### From a Git checkout

To run an unreleased revision, build it from a checkout instead:

```sh
git clone https://github.com/rtCamp/saguri.git
cd saguri
sh scripts/install.sh
```

`scripts/install.sh` runs `npm ci`, compiles the workspace into `dist/`, and installs its production dependencies inside `dist/`. Put `sgr` on your PATH with a user-local link into the checkout:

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

The demo lives in the Saguri repository. Copy it somewhere outside any checkout so the index does not land in the Saguri repository, then index it:

```sh
git clone --depth 1 https://github.com/rtCamp/saguri.git /tmp/saguri-source
cp -R /tmp/saguri-source/demos/wordpress /tmp/saguri-demo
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

This writes the Saguri skill to `.claude/skills/saguri/` and `.agents/saguri/`, adds a marked block to `CLAUDE.md` (or `AGENTS.md` when there is no `CLAUDE.md`), and adds a Claude Code prompt hook (`.claude/hooks/saguri.mjs`, registered in `.claude/settings.json` through `$CLAUDE_PROJECT_DIR`) that points structural questions at `sgr`. The hook path is relative to the project, so `.claude/` can be committed. The agent needs `sgr` on its PATH.

- `--no-skill`, `--no-instructions` and `--no-hook` skip a part.
- `--pre-tool` also nudges broad searches toward `sgr`.
- `--local` keeps the setup out of git for a repository that doesn't ignore Saguri's files. It skips the instruction block, registers the hook in `.claude/settings.local.json`, and lists every path Saguri writes, `.saguri/` included, in `.git/info/exclude`. `sgr uninstall` removes that list again.
- Edited files are backed up next to themselves as `*.saguri.bak`.

To remove only what `install` added:

```sh
sgr uninstall /path/to/project
```

## 5. Keep it up to date

```sh
npm install -g @rtcamp/saguri@latest
sgr doctor
```

Then reindex your projects. For a reproducible install, pin a version (`npm install -g @rtcamp/saguri@0.2.1`); older builds refuse a newer database schema. A checkout install updates with `git pull --ff-only` and `sh scripts/install.sh`.

## Next steps

- [Usage guide](consumer-guide.md): every command and option, ownership rules, Consumer export and troubleshooting.
- [Demo walkthrough](demo.md): the full WordPress and Frappe demos.
- [How Saguri works](how-saguri-works.md): the pipeline, resolution, flows and known blind spots.
