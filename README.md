<h1 align="center">Saguri</h1>

<p align="center">
  <a href="https://www.repostatus.org/#active"><img src="https://www.repostatus.org/badges/latest/active.svg" alt="Project Status: Active"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--2.0--or--later-blue.svg" alt="License: GPL-2.0-or-later"></a>
  <img src="https://img.shields.io/badge/Node-24%2B-5fa04e.svg" alt="Node 24+">
</p>

<p align="center">
  An offline code graph for <b>JavaScript, TypeScript, PHP and Python</b>, with
  WordPress and Frappe built in. <code>sgr</code> answers structural questions —
  who calls this, what handles this hook, how does A reach B, what breaks if I
  change it — so a coding agent or a developer can stop grepping.
</p>

---

Saguri indexes one repository into a single SQLite file under `<repo>/.saguri/`, then answers queries from it as compact text or JSON. Every fact comes from source code, configuration and author doc comments. It makes no model calls and creates no embeddings, at index time or at query time.

> Saguri is in an **internal rollout**: rtCamp engineers use it first and send feedback. It is published to rtCamp's private GitHub Packages registry.

## Get started

You need Node 24 or newer, npm, and a GitHub [personal access token (classic)](https://github.com/settings/tokens) with the `read:packages` scope. Point the `@rtcamp` scope at GitHub Packages once, then install `sgr` globally so it is on PATH for you and your coding agent:

```sh
npm config set @rtcamp:registry https://npm.pkg.github.com
npm config set //npm.pkg.github.com/:_authToken <your-token>
npm install -g @rtcamp/saguri
sgr doctor
```

Then index a project and ask it something:

```sh
sgr index /path/to/project
sgr brief "invoice processing" --repo /path/to/project
sgr refs save_invoice --callers --repo /path/to/project
```

[Getting started](docs/getting-started.md) walks through installation, the first index, the first queries and agent setup in about fifteen minutes. It also covers installing from a Git checkout.

## What it does

- **Languages:** JavaScript, TypeScript, TSX and Vue `<script>` blocks, PHP and Python, parsed with pinned native Tree-sitter grammars. npm and Composer manifests and lockfiles, GitHub workflow files and PHPUnit configs are recorded as configuration facts.
- **Framework hops:** WordPress hooks (`add_action`/`do_action` and filters), REST routes and their callbacks, cron events, WP-CLI commands, blocks, options and meta; Frappe `frappe.call` methods, `hooks.py` doc events and scheduler jobs, and DocType wiring. `path` and `trace` follow these hops across languages, for example JavaScript → REST route → PHP → hook listener.
- **Flows and clusters:** indexing stores execution flows from entry points and groups them into flow families and graph communities.
- **Offline and deterministic:** no network access at query time, no model calls, no embeddings. Every edge carries a confidence; ambiguity is labelled rather than guessed.
- **Token budgets:** query output is bounded. `--budget` caps estimated tokens, long results return a cursor, and `show` returns a whole small body or an outline of a large one.

In a small, single-model pilot (six questions, 30 sessions per tool), agents using Saguri spent 1.69M tokens against 2.76M for Graphify and 4.04M for CodeGraph — 39% and 58% fewer — and answered 29 of 30 fully correctly against 23 and 24. That is a pilot, not a general cost-reduction claim; read the [comparison](docs/comparison.md) and its [limits](docs/comparison.md#limits-and-what-is-not-claimed) before quoting it.

## Choose your next task

| I want to… | Read |
| --- | --- |
| Install Saguri, index a project and run the first queries | [Getting started](docs/getting-started.md) |
| Look up every command, flag and option | [Usage guide](docs/consumer-guide.md) |
| Run the WordPress and Frappe demos | [Demo walkthrough](docs/demo.md) |
| Understand the pipeline, resolution and limits | [How Saguri works](docs/how-saguri-works.md) |
| Use the engine API, storage or Consumer export contract | [Technical guide](docs/technical-guide.md) |
| See how it compares with Graphify and CodeGraph | [Comparison](docs/comparison.md) |
| Know what is verified and what is still open | [Implementation status](docs/implementation-status.md) |

The full documentation index is [docs/index.md](docs/index.md).

## AI agent integration

Saguri talks to agents through its CLI, so it works in any harness that can run a shell command. To set up a repository:

```sh
sgr install /path/to/project
```

This writes the generated Saguri skill to `.claude/skills/` and `.agents/`, adds a marked instruction block to `CLAUDE.md` or `AGENTS.md`, and adds a nonblocking Claude Code prompt hook that nudges structural questions toward `sgr`. `--no-skill`, `--no-instructions` and `--no-hook` skip each part; `--pre-tool` adds an optional broad-search nudge. `--local` sets Saguri up for one developer without changing anything the repository tracks: no instruction block, the hook goes in `.claude/settings.local.json`, and every path Saguri writes (`.saguri/` included) is listed in `.git/info/exclude` rather than `.gitignore`. Settings are parsed as JSONC and backed up before they are edited.

```sh
sgr uninstall /path/to/project
```

removes only what `install` added and keeps your own content. `sgr skill` prints the skill without installing it.

## Folder structure

```
packages/       # the engine, one workspace per layer
├── core/       #   SQLite schema, migrations, stable IDs
├── parse/      #   Tree-sitter parsing and the worker pool
├── registry/   #   pack contracts and the built-in pack list
├── indexer/    #   discovery, provenance, parse cache, incremental writes
├── resolve/    #   reference resolution and framework hop linking
├── query/      #   brief, refs, trace, path, impact, search, status
├── flow/       #   flows, flow families, communities, fingerprints
├── engine/     #   the indexGraph orchestration API
├── tools/      #   agent-facing commands and the generated skill
├── consumer/       #   cluster export for the Consumer knowledge base
├── viz/        #   visualization support
└── cli/        #   the sgr command
packs/          # language and framework knowledge: php, js-ts, python, wordpress, frappe, config
grammars/       # vendored Tree-sitter WASM grammars (the native bindings come from npm)
skills/         # the agent skill
demos/          # self-contained WordPress and Frappe demo projects
benchmarks/     # accuracy and agent-cost task sets and harnesses
scripts/        # build, install, checks and benchmark runners
actions/setup/  # composite action that installs sgr in other repositories' workflows
docs/           # these guides
```

## License

Saguri is Copyright (C) 2026 rtCamp and licensed under the [GNU General Public License, version 2 or (at your option) any later version](LICENSE) (GPL-2.0-or-later). The license applies to all prior versions of this repository as well.

`packs/wordpress/src/core-hooks.json` is generated from `@wp-hooks/wordpress-core`, which is GPL-3.0-or-later; its license text is in [`packs/wordpress/HOOK-CATALOG-LICENSE`](packs/wordpress/HOOK-CATALOG-LICENSE).

<p align="center">
  <a href="https://rtcamp.com"><img src="https://n8e0ka87m9.gdcdn.us/kfnbt046p8/GitHub_Banner.webp" alt="rtCamp — high-performance enterprise WordPress" width="100%"></a>
</p>
