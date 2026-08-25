# saguri

A local code knowledge graph for AI coding agents. Parses source with
Tree-sitter, stores scope-aware symbols and relationships in SQLite, and answers
task-shaped questions over a CLI — or MCP, for what wants MCP. No embeddings, no
vector database, no server.

Targets PHP, JavaScript, TypeScript and Python, with deep WordPress and Frappe
semantics. See [PLAN.md](PLAN.md) for the design and the measurements behind it.

**Status: M0–M9 complete.** Indexing, scope-aware resolution, WordPress and
Frappe packs, the agent surface over CLI and MCP, and the visualizer all work end
to end against real repositories.

Resolution is measured rather than asserted. Against 200 hand-labelled reference
sites in WordPress core, scored at the confidence an agent would act on:
**precision 100%, recall 100%, abstention 100%** — every answer it gives is
right, it gives every answer it owed, and it declines every time it should.
`scripts/score-labels.ts` reproduces it.

Coverage is the other half, and it is quoted against a denominator that says what
it means. Of WordPress core's 155,532 references, 32% name something with **no
definition in the index at all** — `isset`, `substr`, `Math.round`, `$.extend` —
and no resolver can ever answer those. Of the 105,569 that remain, **86% resolve
to an answer an agent can act on**. See [PLAN.md](PLAN.md) for the same figures
on Frappe and fastapi, and for why that ratio should not be compared across
repositories.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/rtCamp/saguri/main/scripts/install.sh | sh
```

Puts `sgr` in `~/.local/bin`. Set `SAGURI_BIN_DIR` to install elsewhere, or
`SAGURI_BASE_URL` to pull the binaries from an internal mirror. While the
repository is private you need `SAGURI_TOKEN` -- release assets on a private
repository are not readable anonymously, and the anonymous request 404s in a
way that is indistinguishable from a missing build.

```bash
sgr index .                       # parse, resolve, run framework passes
sgr query "how are revisions saved"
sgr tools                         # the surface an agent calls
sgr callers wp_insert_post        # every tool is a subcommand, answering JSON
sgr viz .                         # browser visualizer
sgr mcp .                         # the same tools over MCP, for what wants MCP
```

## Give it to your agent

The integration is a skill over the CLI, so anything that can run a command can
use it. In Claude Code:

```
/plugin marketplace add rtCamp/saguri
/plugin install saguri@saguri
```

For any other harness, the skill is one file — point your agent's instructions
at [`skills/saguri/SKILL.md`](skills/saguri/SKILL.md), or clone it where your
harness looks for skills:

```sh
git clone --depth 1 https://github.com/rtCamp/saguri ~/.saguri-src \
  && cp -r ~/.saguri-src/skills/saguri ~/.claude/skills/saguri
```

It tells the agent how to index a repository, which subcommand answers which
question, and how to read a confidence and a provenance. `sgr tools` and
`sgr <tool> --help` are generated from the tool definitions, so the surface an
agent discovers at runtime cannot drift from the binary.

## Develop

```bash
bun install
bun run typecheck
bun test
bun run scripts/check-pack-isolation.ts
bun run build          # all five platform binaries
bun run build:local    # host only
bun run sgr doctor      # run from source
```

## Layout

```
packages/
  core/       schema, migrations, database, stable ids   (no language or framework knowledge)
  parse/      wasm grammar host, worker pool, extraction
  resolve/    scope + binding tables, SQL resolver
  indexer/    file discovery, provenance, incremental writes
  query/      retrieval — context packs, search, blind-spot accounting
  registry/   pack contract, node/edge vocabulary
  mcp/        MCP server over stdio
  viz/        HTTP API + browser visualizer
  cli/        subcommands — every tool, over the same definitions as MCP
packs/        language and framework packs               (php, wordpress, js-ts, python, frappe)
skills/       the skill an agent installs
grammars/     vendored Tree-sitter .wasm, ABI-pinned
scripts/      build, scoring, pack-isolation check
```

### The pack rule

Framework and language knowledge lives in `packs/`, never in `packages/`. Adding
a pack must touch only `packs/<name>/` plus one line in
`packages/registry/src/packs.ts`.

This is enforced, not merely intended — `scripts/check-pack-isolation.ts` runs in
CI and fails the build on framework vocabulary in core. The predecessor project
kept its core free of framework name strings by discipline alone and still ended
up with WordPress's two hook kinds hardcoded in its shared type package, its
traversal code, its analysis weights, and its visualizer's colour table.

## Why Bun

Measured on WordPress core (1,959 PHP files, 666k LOC, 5.09M AST nodes):

- WASM Tree-sitter in 8 workers parses it in **1.40s**; native single-threaded in 1.90s.
- Native Tree-sitter **crashes Bun** in two or more workers (`NAPI FATAL ERROR`),
  which is why grammars are WASM and the database is `bun:sqlite` rather than
  `better-sqlite3`.
- `bun:sqlite` sustains 571k inserts/sec; graph traversals at 500k symbols /
  1.7M edges run in 0.01–0.6 ms.
- `bun build --compile` produces all five platform binaries from one machine in
  ~1s, each running with no Bun installed and a 20–30 ms cold start.
