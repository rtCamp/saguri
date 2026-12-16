# Saguri

Saguri (`sgr`) builds an offline code graph of one repository and answers structural questions from it: who calls a function, what it calls, which listeners a hook has, how one symbol reaches another across languages and framework dispatch, and what a change could break. It covers JavaScript, TypeScript, PHP and Python, with WordPress, Frappe and configuration packs. Facts come from source, configuration and author doc comments; there are no model calls and no embeddings. Start with [Getting started](getting-started.md).

## How the pieces fit

Saguri is a stack of npm workspaces whose dependencies point one way. Language and framework knowledge lives only in packs, which plug into parsing and resolution. A CI check (`scripts/check-pack-isolation.ts`) keeps framework vocabulary out of `packages/`.

| Piece | What it provides | Where it is documented |
| --- | --- | --- |
| `packages/core` | SQLite access, append-only migrations, stable IDs, hashing, canonical publication | [How Saguri works](how-saguri-works.md#package-ownership) |
| `packages/parse` | Native Tree-sitter parsing, extraction types, the parser worker pool | [How Saguri works](how-saguri-works.md#architecture) |
| `packages/registry` | Pack contracts and the built-in pack list | [How Saguri works](how-saguri-works.md#package-ownership) |
| `packages/indexer` | Discovery, provenance, sanitized parse cache, incremental writes, index lock | [How Saguri works](how-saguri-works.md#indexing-pipeline) |
| `packages/resolve` | Conservative reference resolution with confidence; framework hop linking | [How Saguri works](how-saguri-works.md#resolution) |
| `packages/query` | `brief`, `refs`, `trace`, `path`, `impact`, search and status | [Getting started](getting-started.md#explore-code) |
| `packages/flow` | Stored flows, flow families, graph communities, tags, fingerprints | [How Saguri works](how-saguri-works.md#execution-clusters) |
| `packages/engine` | The `indexGraph` orchestration API | [How Saguri works](how-saguri-works.md#engine-api) |
| `packages/tools` | Agent-facing command definitions and the generated skill | [How Saguri works](how-saguri-works.md#agent-interface) |
| `packages/viz` | Visualization support | [How Saguri works](how-saguri-works.md#agent-interface) |
| `packages/cli` | The `sgr` command, output budgets, agent installation | [Getting started](getting-started.md#4-set-up-a-coding-agent) |
| `packs/*` | `php`, `js-ts`, `python`, `wordpress`, `frappe`, `config` | [How Saguri works](how-saguri-works.md#language-and-framework-packs) |

## Command reference

Query commands accept `--repo <path>`, `--json` or `--compact`, `--budget <tokens>` and `--cursor <value>`. `sgr help` prints the same list.

| Task | Command |
| --- | --- |
| Build or update the graph, flows and clusters | `sgr index <repo>` |
| Find code for a task when you do not know the names | `sgr brief "<task>"` |
| Read one or more symbols | `sgr show <symbol> [<symbol>…] [--body]` |
| Read part of a large symbol | `sgr source <symbol> --find "a\|b"` or `--lines <start>-<end>` |
| Callers or callees with call sites | `sgr refs <symbol> --callers` / `--callees` |
| Execution trace, down or up | `sgr trace <symbol> [--up]` |
| How A reaches B, across framework hops | `sgr path <from> <to>` |
| What a change could break | `sgr impact <symbol>` |
| Firing sites and listeners of a hook | `sgr hook <name>` |
| Framework and config facts | `sgr entity [--kind <kind>] [--name <name>]` |
| Stored execution flows | `sgr flow [--symbol <entry>]` |
| Index freshness and counts | `sgr status [--verify]` |
| Set up or remove agent integration | `sgr install <repo>` / `sgr uninstall <repo>` |
| Print the agent skill | `sgr skill` |
| Check the installation | `sgr doctor` / `sgr version` |

| I want to… | Read |
| --- | --- |
| Install Saguri and run the first queries | [Getting started](getting-started.md) |
| Look up command options, ownership rules and troubleshooting | [Getting started](getting-started.md#explore-code) |
| Run the WordPress and Frappe demos | [Demo walkthrough](demo.md) |
| Understand indexing, resolution, flows and limits | [How Saguri works](how-saguri-works.md) |
| Call the engine from code, or read the storage layout | [How Saguri works: Engine API](how-saguri-works.md#engine-api) |
| Compare Saguri with Graphify and CodeGraph | [Comparison](comparison.md) |
