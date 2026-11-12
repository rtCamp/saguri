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

For private Git-clone installation, PATH setup, project queries and Consumer exports, see the [consumer guide](docs/consumer-guide.md). For package ownership, the engine API, storage, export semantics and deployment contracts, see the [technical guide](docs/technical-guide.md). For measured speed, accuracy and agent-cost results against Graphify and CodeGraph, see the [comparison](docs/comparison.md).

## Demo

See [the walkthrough](docs/demo.md). Two self-contained demos exercise a JavaScript → WordPress REST → PHP → hook-handler path, and a JavaScript → Frappe Python method path.

```sh
npm run sgr -- index demos/wordpress --json
npm run sgr -- brief invoice --repo demos/wordpress
npm run sgr -- path submitInvoice notify_accounting --repo demos/wordpress
npm run sgr -- trace submitInvoice --repo demos/wordpress --json
npm run sgr -- consumer export --repo demos/wordpress --json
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
- `flow [--symbol <entry>]`: stored execution flows; with `--symbol` and `--compact` or `--json`, the steps of that entry point's flows.
- `consumer export --version 2 --consumer <name> [--changed]`: filtered, streamed Consumer snapshots with explicit acknowledgement.
- `consumer ack <export-file> --consumer <name>`: acknowledge a durably processed snapshot.
- `consumer grep <literal> [--include-data]`: bounded source literal discovery with enclosing symbols.
- `show <symbol>`: signature, documentation and details; `--body` includes a small body.
- `status [--verify]`: cached health and counts; `--verify` hashes disk files and checks the current stamp.

Query commands accept `--repo`, `--json`, `--budget` (estimated tokens) and `--cursor`. Stable ID prefixes of at least six characters are accepted when unique. A cursor is invalid after its result changes. Version 2 Consumer exports stream complete JSON/NDJSON snapshots to stdout or arbitrary `--out` paths; use filters and `--max-members` to bound summary groups. They support consumer checkpoints, deletion manifests and full payload hashes. Legacy `consumer export` and `flow --export` retain emission acknowledgements and fingerprint comparison. See [the adapter contract](packages/consumer/README.md).

Use checked-in `.saguri.json` provenance rules to distinguish installed plugins/themes from client code. Add `"index": false` to a rule to skip its code while keeping plugin/theme inventory. WordPress inventory records names, versions, authors and directory units; `entity --kind plugin` and `entity --kind theme` expose it. `index --source-sha <sha>` records caller attribution for archives, and status/export distinguish that assertion from verified Git identity. See [ownership and source identity](docs/consumer-guide.md#ownership-and-source-identity).

Indexes and caches default to `<repo>/.saguri/`. Set `SAGURI_CACHE_DIR` to share sanitized parse results. Index locking exits with code 73 if another indexer holds the repo lock. A crashed process may leave `index.lock`; verify that its recorded PID is no longer running before removing it.

Indexing keeps a mutable SQLite working graph by default. Verified unchanged runs skip graph writes; edits refresh affected resolution, flows and search. Use `index <repo> --canonical` when you need a compact, byte-identical database artifact across fresh and incremental histories. Canonical publication adds whole-graph work. `--workers <n>` sets a maximum; the current pool caps at four, and small dirty batches use fewer workers and only their required grammars. Built-in packs use pinned native Tree-sitter bindings on Node; custom packs can still supply a WASM grammar. Recognized TypeDoc renderer assets remain tracked as generated files. See [the architecture guide](docs/how-saguri-works.md) for the pipeline and complexity limits.

`install <repo>` writes the generated skill, a marked instruction block and a nonblocking prompt hook. `--no-skill`, `--no-instructions`, `--no-hook` skip each part; `--pre-tool` adds the optional broad-search nudge. `uninstall <repo>` removes owned additions and preserves user content. Settings are parsed as JSONC and backed up before edits. Usage stays local.

The old command spellings remain available for compatibility. The UI milestone is outside this implementation scope.

## Code graph and Consumer

Saguri owns parsing, resolution, framework/config facts, queries, stored flows, clustering, tags and fingerprints. `@saguri/engine` exposes the graph pipeline to code consumers, without importing Consumer. `@saguri/consumer` consumes its cluster tables and owns export serialization and receipts. The CLI loads that module for `sgr consumer export`; normal indexing and queries use the graph packages. Historical schema tables and canonical receipt migration remain for upgrade compatibility.

Flow families use specificity-weighted symbols, forward control edges and named effects/triggers, with every pair required to match. Exports include cohesion and suspect-family diagnostics. See [flow family quality and reviewed evaluation](docs/flow-family-quality.md) for thresholds, limitations and the labelling workflow.

Rename/history mapping and resumable export cursors remain future work. Docs, issues, relevance scoring and AI summaries are outside Saguri. See [the technical guide](docs/technical-guide.md#remaining-consumer-system) for the integration boundary.

## Verification status

[Implementation status](docs/implementation-status.md) distinguishes working features from deferred labels, human review and benchmark gates. [PLAN.md](PLAN.md) and [spec.md](spec.md) remain the full requirements. A small agent-cost pilot is in the [comparison](docs/comparison.md#agent-cost); the formal multi-model benchmark has not been run, so no general cost-reduction claim is made.

Published documentation lives in `docs/`. Internal audits, performance reports, comparison diagrams and raw measurements live locally in the gitignored `.docs/` directory. Benchmark/report scripts write their documentation outputs there.
