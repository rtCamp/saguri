# saguri

Internal, offline code graphs for JavaScript/TypeScript, PHP, Python, WordPress and Frappe. Source, config and author doc comments supply every fact. No model calls or embeddings.

Requires Node 24+ and npm. From this checkout:

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run sgr -- help
```

The compiled workspace is in `dist/`. Run `npm ci --omit=dev` **from inside `dist/`** before using it independently, then `node packages/cli/src/bin.js help`. `scripts/install.sh` performs those steps.

## Demo

See [the walkthrough](docs/demo.md). Two self-contained demos exercise a JavaScript → WordPress REST → PHP → hook-handler path, and a JavaScript → Frappe Python method path.

```sh
npm run sgr -- index demos/wordpress --json
npm run sgr -- brief invoice --repo demos/wordpress
npm run sgr -- path submitInvoice notify_accounting --repo demos/wordpress
npm run sgr -- trace submitInvoice --repo demos/wordpress --json
npm run sgr -- flow --export --repo demos/wordpress --json
npm run sgr -- index demos/frappe --json
npm run sgr -- path syncInvoice sync_invoice --repo demos/frappe
```

## Commands

- `index <repo> [--no-clusters | --clusters-only] [--canonical] [--json]`: update the repo graph, flows and clusters by default. Consumer's cluster export needs fresh clusters.
- `brief <task>`: budgeted context, signatures, author summaries and small bodies.
- `refs <symbol> [--callers | --callees]`: references with coordinates.
- `trace <symbol> [--up]`: bounded breadth-first execution trace.
- `path <from> <to>`: shortest path over calls and registered framework hops.
- `impact <symbol>`: reverse execution reachability.
- `hook <name>`: firing sites and listeners.
- `entity [--name value] [--kind value]`: framework and config facts.
- `flow [--export] [--changed]`: stored flows or fingerprinted cluster export.
- `show <symbol>`: signature, documentation and details; `--body` includes a small body.
- `status [--verify]`: cached health and counts; `--verify` hashes disk files and checks the current stamp.

Query commands accept `--repo`, `--json`, `--budget` (estimated tokens) and `--cursor`. Stable ID prefixes of at least six characters are accepted when unique. A cursor is invalid after its result changes. Use `flow --export --out clusters.json` to write the complete export inside `.saguri/` without the response cap. Exported pages are acknowledged after emission; `--changed` compares fingerprints to those acknowledgements.

Indexes and caches default to `<repo>/.saguri/`. Set `SAGURI_CACHE_DIR` to share sanitized parse results. Index locking exits with code 73 if another indexer holds the repo lock. A crashed process may leave `index.lock`; verify that its recorded PID is no longer running before removing it.

Indexing keeps a mutable SQLite working graph by default. Verified unchanged runs skip graph writes; edits refresh affected resolution, flows and search. Use `index <repo> --canonical` when you need a compact, byte-identical database artifact across fresh and incremental histories. Canonical publication adds whole-graph work. `--workers <n>` sets a maximum; the current pool caps at four, and small dirty batches use fewer workers and only their required grammars. Built-in packs use pinned native Tree-sitter bindings on Node; custom packs can still supply a WASM grammar. Recognized TypeDoc renderer assets remain tracked as generated files. [The frozen-baseline comparison](docs/final-optimization.md) records current clustered build times, memory and accuracy checks; [earlier optimization results](docs/optimization-results.md) retain the historical measurements.

`install <repo>` writes the generated skill, a marked instruction block and a nonblocking prompt hook. `--no-skill`, `--no-instructions`, `--no-hook` skip each part; `--pre-tool` adds the optional broad-search nudge. `uninstall <repo>` removes owned additions and preserves user content. Settings are parsed as JSONC and backed up before edits. Usage stays local.

The old command spellings remain available for compatibility. The UI milestone is outside this implementation scope.

## Verification status

[Implementation status](docs/implementation-status.md) distinguishes working features from deferred labels, human review and benchmark gates. [PLAN.md](PLAN.md) and [spec.md](spec.md) remain the full requirements. No agent-cost reduction claim has been established.
