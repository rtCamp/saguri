# Configuration

Indexing options, ownership rules, CI, installation details and troubleshooting.

## Indexing options

```sh
sgr index /absolute/path/to/project --json
sgr status --repo /absolute/path/to/project --verify --json
```

Check the report's `status`, `failed` and `truncated` fields before treating an index as complete. `doctor` checks the installation; `status --verify` checks the index against the files on disk.

| Option | Effect |
| --- | --- |
| `--workers 4` | Allow up to four parser workers (the maximum); small batches may use fewer or none |
| `--no-parallel` | Parse on the main thread |
| `--no-clusters` | Update the graph and flows, but leave clusters stale |
| `--clusters-only` | Rebuild clusters from the stored graph without reading source changes |
| `--full` | Ignore the file-hash shortcuts and reindex everything |
| `--canonical` | Also publish a compact, byte-for-byte reproducible database; adds whole-graph work |
| `--source-sha <sha>` | Record a commit you supply for the indexed source; it is stored as unverified |

Later runs reuse unchanged files, and a run with nothing changed skips graph writes. A Saguri update that changes the parser or extractors reparses everything once.

## Ownership rules

Saguri classifies every file as `first_party`, `third_party`, `platform`, `generated` or `test`. Ownership decides what `brief` ranks first, what seeds flows and clusters, and what counts as your code. Check a `.saguri.json` into the repository root to set it. Rules use repository-relative globs, apply after the built-in defaults, and the last match wins:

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

Use the actual plugin and theme roots in your repository, including `wp-content/` if present. Author strings alone never establish ownership. Run `sgr index` after changing rules; ownership changes reuse parsed source, and `status --verify` notices when the rules changed.

### Tests

Test code is classified as `test` by default: `tests/`, `test/`, `Tests/`, `Test/`, `__tests__/`, `__mocks__/`, `spec/`, `*Test.php`, `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.py`, `tests.py`, `test.py` and `conftest.py`. Tests stay indexed, searchable and visible as callers (`refs --provenance test`), but hooks, options and other framework facts they register are not recorded, and they seed no flows or clusters. A vendored library's tests stay `third_party`.

To treat tests as project code, claim them: `{ "pattern": "tests/**", "provenance": "first_party" }`. A rule can also mark other paths as `"test"`.

### Skip bundled code

When bundled plugins or themes dominate the repository, add `"index": false` to their rule to keep them out of the index:

```json
{
  "provenance": [
    { "pattern": "plugins/woocommerce/**", "provenance": "third_party", "index": false },
    { "pattern": "plugins/woocommerce/my-extension/**", "provenance": "first_party", "index": true },
    { "pattern": "themes/bundled/**", "provenance": "third_party", "index": false }
  ]
}
```

The last matching rule controls both ownership and indexing, and an omitted `index` means `true`.

- Skipped files are discovered but contribute no symbols, references, edges, flows or clusters.
- Your hook listeners stay in the graph even when the plugin that fires the hook is skipped.
- The plugin and theme inventory still reads the first 8 KiB of each header file, so `entity --kind plugin` keeps names, versions, authors and paths for skipped units.
- Reindexing after a rule change removes facts for newly skipped files, and parses only the files you re-enable.
- Index reports and `status` include `skipped_by_rule: { files, by_pattern }`.

## Source identity

`sgr status --json` records which source an index was built from: `source_sha`, `clean`, the Saguri build and a `snapshot_identity`. `source_sha_verified` is true only when the indexed files match the Git blobs at that commit; skipped files are outside that claim. `clean` covers the whole working tree, so an edit in a skipped file can make it false while the indexed source is still verified. A SHA passed with `--source-sha` stays an unverified assertion. Check `source_sha_verified` before citing an index as evidence for a specific commit.

`flows_truncation` reports which depth, fan-out or node caps were hit while building flows, and how many entries and flows that affected.

## Use Saguri in GitHub Actions

Install the published package in a workflow:

```yaml
- run: npm install -g @rtcamp/saguri
```

Or build a pinned commit with the setup action in [`actions/setup`](../actions/setup/action.yml):

```yaml
- uses: rtCamp/saguri/actions/setup@<commit-sha>
  with:
    repo: .            # optional: index this checkout; omit to only install sgr
```

The action builds the CLI from the pinned revision and puts `sgr` on PATH. With `repo` set, it also indexes the checkout and fails the step if the index is incomplete. Its outputs are `cli`, the compiled entry point, and `report`, the index JSON report. It needs no token.

## Installation details

### Install from a Git checkout

To run an unreleased revision, build it from a checkout:

```sh
git clone https://github.com/rtCamp/saguri.git
cd saguri
sh scripts/install.sh
```

`scripts/install.sh` runs `npm ci`, compiles the workspace into `dist/` and installs its production dependencies there. Put `sgr` on your PATH with a link into the checkout:

```sh
chmod +x dist/packages/cli/src/bin.js
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/dist/packages/cli/src/bin.js" "$HOME/.local/bin/sgr"
export PATH="$HOME/.local/bin:$PATH"   # add this line to your shell startup file too
```

Keep the checkout where it is; the link points into it. If `$HOME/.local/bin/sgr` already exists, check what it points to before replacing it.

### Release archives

Each GitHub release carries `saguri-<tag>-<platform>-<arch>.tar.gz` with production `node_modules` included. Use it only on the matching operating system and CPU architecture. A package install resolves native dependencies on your machine instead.

### Native grammars

The five Tree-sitter grammars are native modules. A clean macOS arm64 install loads them without approving install scripts. A platform that has to compile them needs a compiler toolchain and permitted install scripts. npm does not apply a dependency's `overrides`, so an installed package can contain an extra Tree-sitter version required by grammar peer dependencies, which may also need compiling. Treat `sgr doctor` and a test index as the installation check.

## Update or pin

```sh
npm install -g @rtcamp/saguri@latest
sgr doctor
```

Update a checkout install with `git pull --ff-only` and `sh scripts/install.sh`. Reindex each project after an update.

### Update from 1.0.0

Existing indexes and installs keep working. The next `sgr index` adds the `.gitignore` inside `.saguri/` and removes the absolute paths 1.0.0 stored in the index; the next `sgr install` does the same for the install record. After that:

- `.saguri/` and `*.saguri.bak` lines you added to `.gitignore` are no longer needed.
- `install` no longer writes `*.saguri.bak` backups. Nothing reads the ones 1.0.0 left, so you can delete them.

For a reproducible install, pin a version (`npm install -g @rtcamp/saguri@<version>`), or check out a reviewed commit or release tag before running the installer. `sgr version` reports the version, and each index records the build's commit as `saguri_ref`. Older builds refuse a database with a newer schema, so check compatibility before rolling back.

## Storage

The index, its status snapshot and the index lock live in the project's `.saguri/` directory. The directory has its own `.gitignore`, so git never sees it, and the state files record paths relative to the project. Set `SAGURI_CACHE_DIR` to share a sanitized parse cache between indexes.

Indexing redacts detected secrets, but the graph is still derived from your source: handle it with the same care.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| No index | Run `sgr index <project>` |
| Stale results | Run `sgr status --verify`, then reindex |
| Exit code 73 | Another indexer holds the project's lock. If a crash left `.saguri/index.lock`, confirm its recorded PID is no longer running before deleting it |
| Native parser or runtime failure | Check Node 24+, reinstall on the target machine and run `sgr doctor` |
| Truncated output | Follow the printed cursor, or narrow the query |
