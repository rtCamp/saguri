# Getting started

This guide installs `sgr`, indexes the bundled WordPress demo, runs the first queries against it, and sets up a coding agent to use it. The first run takes about fifteen minutes. The sections after it are a reference for installation, `.saguri.json` ownership rules, query commands, GitHub Actions, updates, storage and troubleshooting.

Saguri builds a local code graph for JavaScript, TypeScript, TSX, PHP and Python, with WordPress, Frappe and configuration facts. Facts come from source and author comments; Saguri makes no model calls and creates no embeddings.

## Prerequisites

- **Node 24 or newer** and npm. Check with `node -v`.
- A GitHub [personal access token (classic)](https://github.com/settings/tokens) with the `read:packages` scope. Fine-grained tokens do not work with the npm registry.
- **Git**, for the demo in step 2 or a checkout install.
- On a platform without a prebuilt Tree-sitter binding, a C/C++ compiler toolchain, so npm can build the native grammars.

## 1. Install

`@rtcamp/saguri` is published to GitHub Packages. Point the `@rtcamp` scope at it and store your token once, then install globally:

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

For your own projects, run the same command on the repository root. If bundled plugins or themes dominate a WordPress repository, skip them with `.saguri.json` rules first; see [Ownership and source identity](#ownership-and-source-identity).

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

Add `--json` for full records or `--compact` for structured, de-duplicated rows. `--budget <tokens>` caps the response; a truncated result prints a cursor to continue with `--cursor`. A missing edge does not prove a call cannot happen: dynamic names stay unresolved. [Explore code](#explore-code) covers every query command.

## 4. Set up a coding agent

```sh
sgr install /path/to/project
```

This writes the Saguri skill to `.claude/skills/saguri/` and `.agents/saguri/`, adds a marked block to `CLAUDE.md` (or `AGENTS.md` when there is no `CLAUDE.md`), and adds a Claude Code prompt hook (`.claude/hooks/saguri.mjs`, registered in `.claude/settings.json` through `$CLAUDE_PROJECT_DIR`) that points structural questions at `sgr`. The hook path is relative to the project, so `.claude/` can be committed and works in every clone; reinstalling replaces the absolute hook path that earlier versions wrote. The agent needs `sgr` on its PATH.

- `--no-skill`, `--no-instructions` and `--no-hook` skip a part.
- `--pre-tool` also nudges broad searches toward `sgr`.
- `--local` keeps the setup out of git for a repository that doesn't ignore Saguri's files. It skips the instruction block, registers the hook in `.claude/settings.local.json`, and lists every path Saguri writes, `.saguri/` included, in `.git/info/exclude`. `sgr uninstall` removes that list again.
- Existing settings are parsed as JSONC. Edited files are backed up next to themselves as `*.saguri.bak`.
- `--json` prints what was written as JSON.

To remove only what `install` added:

```sh
sgr uninstall /path/to/project
```

## Install details

A workflow in another repository reads the package with its `GITHUB_TOKEN` only after that repository is added under the package's **Manage Actions access**; otherwise use the [setup action](#use-saguri-in-github-actions).

Each GitHub release also carries an archive named `saguri-<tag>-<platform>-<arch>.tar.gz`. An archive includes production `node_modules`, so use it only on the matching operating system and CPU architecture. A package installation resolves native dependencies on your machine instead. npm does not apply a dependency's `overrides`, so an installed Saguri package can contain an additional Tree-sitter version required by grammar peer dependencies; that version may need compiling where no prebuilt binary exists.

A clean macOS arm64 install with npm 11.19.0 loads all five native grammars without approving install scripts. A platform that has to compile the grammars from source needs its compiler toolchain and permitted install scripts. Treat `sgr doctor` and a test index as the installation check.

### Use Saguri in GitHub Actions

Other repositories can install `sgr` in a workflow with the composite action in [`actions/setup`](../actions/setup/action.yml), pinned to a Saguri commit that contains it:

```yaml
- uses: rtCamp/saguri/actions/setup@<commit-sha>
  with:
    repo: .            # optional: index this checkout; omit to only install sgr
```

The action builds the CLI from the pinned revision, puts `sgr` on PATH, and, when `repo` is set, indexes that checkout and fails the step if the index is incomplete. Its outputs are `cli` (the compiled entry point) and `report` (the index JSON report). It needs no extra token.

## Indexing options

```sh
sgr index /absolute/path/to/project --json
sgr status --repo /absolute/path/to/project --verify --json
```

Check the returned `status`, `failed` and `truncated` fields before treating an index as complete. `doctor` verifies installation health; `status --verify` checks the indexed project against files on disk.

- `--workers 4`: allow up to four parser workers; small batches may use fewer or none.
- `--no-parallel`: parse on the main thread.
- `--no-clusters`: update the code graph and flows without recomputing clusters.
- `--clusters-only`: rebuild clusters from the stored graph. This does not ingest source changes.
- `--full`: ignore file hash shortcuts and reindex.
- `--canonical`: publish a compact deterministic database; this adds whole-graph work.
- `--source-sha <sha>`: attach a caller-supplied commit to an archive; the assertion is explicitly unverified.

## Ownership and source identity

Check in `.saguri.json` to classify bundled code. Rules use repository-relative globs; later matches win, after generic and framework defaults:

```json
{
  "provenance": [
    { "pattern": "plugins/**", "provenance": "third_party" },
    { "pattern": "themes/**", "provenance": "third_party" },
    { "pattern": "plugins/my-features/**", "provenance": "first_party" },
    { "pattern": "themes/my-theme/**", "provenance": "first_party" }
  ]
}
```

Use the actual plugin/theme roots in your repository, including `wp-content/` if present. Ownership is explicit; author strings alone do not establish ownership. Reindex after changing rules. Ownership changes reuse parsed source, refresh derived analysis and are detected by `status --verify`. `brief` prioritizes first-party discovery, then the repository's tests, while retaining explicitly named dependency symbols. Within each tier it ranks a prose question by how many of its words a symbol's own name carries, then its class and its doc summary, so `FeaturesSettingsPage` outranks helpers whose docs merely repeat "enabled". Normal search retains lexical relevance.

Test code gets its own `test` provenance by default: `tests/`, `test/`, `Tests/`, `Test/`, `__tests__/`, `__mocks__/`, `spec/`, `*Test.php`, `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.py`, `tests.py`, `test.py` and `conftest.py`. Tests remain indexed, searchable and visible as callers (`refs --provenance test`), but the fixture hooks, options, scripts and taxonomies they register (including hooks wired to production callbacks) are not recorded as framework facts, and tests seed no flows or clusters. A vendored library's tests stay `third_party`. To treat tests as project code, claim them in `.saguri.json`, e.g. `{ "pattern": "tests/**", "provenance": "first_party" }`; a rule can also mark other paths as `"test"`. Existing indexes are reclassified on the next `sgr index` without reparsing.

### Skip bundled code

If bundled plugins or themes dominate the repository, add `"index": false` to their provenance rule to keep the index small:

```json
{
  "provenance": [
    { "pattern": "plugins/woocommerce/**", "provenance": "third_party", "index": false },
    { "pattern": "plugins/woocommerce/my-extension/**", "provenance": "first_party", "index": true },
    { "pattern": "themes/bundled/**", "provenance": "third_party", "index": false }
  ]
}
```

The last matching rule controls both provenance and indexing. An omitted `index` means `true`, including in a later exception. Skipped files are discovered but supply no symbols, references, graph edges, flows or clusters. Your indexed hook listeners remain even when their firing sites are skipped. Plugin/theme inventory still reads the first 8 KiB of candidate header files, preserving names, versions, authors, unit/header paths, provenance and discovered file counts. Inventory ownership edges exist only for indexed members.

Run `sgr index <repo>` after changing rules. It removes previously stored facts for skipped files; enabling indexing again parses only the affected files. Index reports and `status.json` include `skipped_by_rule: { files, by_pattern }`; these counts cover discovered supported source and auxiliary files. `status --verify` checks current config and inventory headers, using caller-supplied rules from the last index when present. Skipped body edits do not invalidate indexed source identity. Header edits refresh inventory on the next index.

`entity --kind plugin` and `entity --kind theme` expose compact inventory metadata, including name, version, slug, author, unit path and provenance. Unit ownership edges link indexed files to installed units. Single-file plugins and theme `style.css` headers are supported.

### Source identity

The status snapshot records `source_sha`, `clean`, build stamps and `snapshot_identity`. `source_sha_verified` verifies indexed files against Git blobs at that revision; skipped files are outside that claim. `clean` separately reports cleanliness of the whole repository, so skipped edits can make it false while indexed source remains verified. A caller-provided SHA remains an assertion; editing indexed inputs or ownership clears inherited attribution. Git HEAD alone is insufficient for source citations: inspect `source_sha_verified` and snapshot evidence. `--clusters-only` preserves ingestion identity. Identity lives outside the canonical graph, so timestamps and repository paths do not change graph bytes.

`flows_truncation` reports the depth, fanout or node caps hit, omitted expansions and affected entry/flow counts. Bounded flow steps can affect family membership and fingerprints. Graph communities use direct graph edges and are unaffected by flow caps.

## Explore code

### Which command answers which question

| You want to know | Use |
| --- | --- |
| Where does this feature live? (name unknown) | `brief "<task>"` |
| What does this function do and what is in it? | `show <symbol> --body` |
| One literal or branch inside a large function | `source <symbol> --find "a\|b"` or `--tail` |
| Who calls it, what does it call? | `refs <symbol> --callers` / `--callees` |
| What happens when it runs? | `trace <symbol>`, `flow --symbol <entry> --compact` |
| How does A reach B (including WordPress hooks, Frappe methods)? | `path <from> <to>` |
| What breaks if I change it? | `impact <symbol>` |
| Who fires or listens to a hook? | `hook <name>` |
| What hook callbacks does this method register? | `refs <symbol> --callees` (`registrations`), or `trace <symbol>` for everything registered along the flow |
| Is the index current? | `status --verify` |

Every example below selects its project explicitly. Run `brief` first when you do not know a symbol's name, then reuse returned IDs or coordinates.

```sh
sgr brief "invoice processing" --repo /absolute/path/to/project
sgr show save_invoice --body --repo /absolute/path/to/project
sgr refs save_invoice --callers --repo /absolute/path/to/project --json
sgr refs save_invoice --callees --repo /absolute/path/to/project --json
sgr trace submitInvoice --repo /absolute/path/to/project --json
sgr path submitInvoice notify_accounting --repo /absolute/path/to/project --json
sgr impact notify_accounting --repo /absolute/path/to/project --json
sgr hook invoice_saved --repo /absolute/path/to/project --json
sgr entity --kind meta --repo /absolute/path/to/project --json
sgr flow --symbol submitInvoice --repo /absolute/path/to/project --json
```

The symbol names above work in the bundled WordPress demo; substitute your project's names for real use. See [the demo walkthrough](demo.md) for a complete example.

Skip `brief` when you already know the symbol names. Batch them: `sgr show a b c --body` returns every symbol in one call. A declaration that fits returns its full source; a very large one returns an outline of branches, exits and calls with line numbers, so pick a range from it with `source <symbol> --lines <start>-<end>`. Batch independent lookups instead of making many small calls, since each extra round trip costs an agent the whole conversation again.

### Reading source

Default text is compact. `brief` includes numbered source for small declarations, and `show --body` includes a stored small body. For larger declarations, use `sgr source <symbol> --find "literal|other_literal"` to retrieve matching windows. Spaces and commas remain part of a literal; `|` separates patterns. `--tail` prioritizes final branches. The default is at most 60 source lines under an approximate 800-token budget; `--context`, `--lines` and `--budget` adjust the bounds. Excerpts omit other code, so read enough enclosing context to verify conditions and request more only for missing facts. Check `status` when freshness is in question rather than before every lookup.

### Output formats

`--compact` returns structured query evidence with repeated fields stored once in `common` and varying fields listed in `columns`; each `rows` entry follows that column order. Use it for graph queries (`refs`, `trace`, `path`, `hook`, `flow`) when confidence, relationships and call sites matter. `--json` preserves the conventional full-record schema, including documentation fields. Choose one flag. Normal text remains useful for `brief`, `show --body` and `source`, with duplicate signatures and repeated paths removed. `--budget` sets an estimated response-token budget. When output is truncated and supplies a cursor, repeat the same query with `--cursor <value>` to continue. A cursor becomes invalid when its underlying result changes. Use the value after a printed `id=` label; legacy `#` prefixes also resolve when the ID is unique.

### Hooks, registrations and override dispatch

`refs --callees` and a downward `trace` also return `registrations`: one record per callback the symbol (or, for `trace`, any traced first-party symbol) adds to or removes from a framework hook, with `role` (`listens` or `removes`), `hook`, `hookKind`, `callback`, the resolved `callbackId`/`callbackQname`/`callbackPath`/`callbackLine` (null when the callback did not resolve, or resolved only below confidence 0.5, in which case `resolution` is `ambiguous`), `callbackConfidence`, `priority`, `resolution`, `registeredBy`/`registeredByQname` and the registration `path`/`line`. `registrationsTotal` and `registrationsTruncated` say whether the list was cut, by `--limit` or by `--budget` (registrations get at most half the response budget, always leave room for the first relation, and appear on the first cursor page only; under a budget too small for even the empty fields they are left out). The fields are additive; `items`, `total` and `truncated` keep their meaning. `hook <name>` remains the answer for one hook's full handler list.

If `hook` finds nothing it says `no hook named "<name>"` (in `error` with `--json`) and counts the registrations (not firing or removal sites) whose hook name could not be read statically, with example sites to check by hand. Hook names written as string constants (`self::HOOK`, `Foo::HOOK`, `define()`) are resolved.

A caller that reaches the symbol only through override dispatch is marked: `"dispatch": "override"` in `--json` and `--compact`, and `(override dispatch, confidence=0.7)` in text. `$this->register_routes()` in a base class's constructor is a caller of every subclass's `register_routes` in this sense: it runs that override when the object is that subclass. Pass `--min-confidence 0.8` to see direct calls only.

### Limits

Queries are static and bounded. Dynamic names and runtime behavior may remain unresolved; a missing edge does not prove that a call cannot happen. Search covers names, paths, signatures and documentation, with known framework entities available through `hook` and `entity`. Use scoped `source --find` for literals inside a known declaration, and ordinary text search for literals elsewhere. Live source helpers reject paths outside the repository and redact detected secrets. There is no general persistent literal index.

## Update or pin an installation

```sh
npm install -g @rtcamp/saguri@latest
sgr doctor
```

A checkout install updates with `git pull --ff-only` followed by `sh scripts/install.sh`. Reindex each project after an update; production code changes invalidate the relevant ingestion stamps automatically.

For a reproducible install, pin a package version (`npm install -g @rtcamp/saguri@0.2.2`), or check out a reviewed commit SHA or release tag before running the installer. `sgr version` reports the package version, and the index records the build's commit as `saguri_ref`. Check database schema compatibility before rolling back; older builds refuse a newer schema.

## Storage and troubleshooting

The index, status snapshot and lock live under the indexed project's `.saguri/`. A shared sanitized parse cache can be selected with `SAGURI_CACHE_DIR`. Keep generated state out of source control unless deliberately publishing an artifact.

- No index: run `sgr index <project>`.
- Stale results: run `status --verify`, then reindex.
- Lock exit code 73: another indexer owns that project. If a crash left `index.lock`, confirm that its recorded PID is no longer running before removing it.
- Native parser or runtime failure: verify Node 24+, reinstall on the target machine, and run `doctor`.
- Truncated query output: follow the cursor or narrow the query.

Indexing includes secret redaction, but the graph remains source-derived data: handle it with the same care as the source.

## Next steps

- [Demo walkthrough](demo.md): the full WordPress and Frappe demos.
- [How Saguri works](how-saguri-works.md): the pipeline, resolution, flows, the engine API and known blind spots.
- [Comparison](comparison.md): how Saguri measures against Graphify and CodeGraph.
