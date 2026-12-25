# Coding agents

Saguri's main users are coding agents. Instead of grepping and reading whole files to work out who calls what, an agent asks `sgr` and gets a short, cited answer. Agents use it through the CLI, so it works with Claude Code, Codex or any agent that can run a shell command. There is no MCP server and no background daemon.

## Set it up

Install `sgr` globally so the agent can run it by name ([Getting started](getting-started.md#1-install)), index the project, then add the integration:

```sh
sgr index /path/to/project
sgr install /path/to/project
```

`install` adds three things. Each can be skipped.

| Part | What it writes | Skip with |
| --- | --- | --- |
| Skill | `.claude/skills/saguri/` and `.agents/saguri/`: which command answers which question | `--no-skill` |
| Instructions | A marked block in `CLAUDE.md`, or `AGENTS.md` when there is no `CLAUDE.md` | `--no-instructions` |
| Prompt hook | `.claude/hooks/saguri.mjs`, registered in `.claude/settings.json`, which points structural-looking prompts at `sgr` (Claude Code) | `--no-hook` |

The hook is registered through `$CLAUDE_PROJECT_DIR`, so `.claude/` can be committed and works in every clone. Existing settings files are parsed as JSONC and merged, never overwritten, and each edited file is backed up next to itself as `*.saguri.bak`.

Other options:

- `--pre-tool` also nudges broad file searches toward `sgr`.
- `--local` keeps everything out of git, for a repository that shouldn't track Saguri's files. It skips the instruction block, registers the hook in `.claude/settings.local.json`, and lists every path Saguri writes, `.saguri/` included, in `.git/info/exclude`.
- `--json` prints what was written.

## What to commit

Commit the files that set up the agent, so every clone gets it:

- `.claude/skills/saguri/` and `.agents/saguri/`
- `.claude/hooks/saguri.mjs` and `.claude/settings.json`
- the marked block in `CLAUDE.md` or `AGENTS.md`

`.saguri/` stays out of git on its own: it holds the index, the install record and usage counts, and carries a `.gitignore` that covers the whole directory. Keep the `*.saguri.bak` backups out of git too:

```sh
printf '*.saguri.bak\n' >> .gitignore
```

To keep everything untracked instead, use `--local`.

`sgr skill` prints the skill text. It is generated from the command definitions, so it always matches the installed version.

## Remove it

```sh
sgr uninstall /path/to/project
```

This removes only what `install` added, including the `--local` exclude list.

## Keep the index fresh

Saguri never watches files. Run `sgr index` after pulling or editing code; a run with nothing changed finishes quickly and writes nothing. When an agent is unsure whether results are current, `sgr status --verify` checks the index against the files on disk.

## How agents get the most from it

The skill teaches these habits; they are worth knowing if you write your own instructions.

- **Start with `brief`** when the names are unknown, then reuse the `id=` values it returns.
- **Skip `brief` when the names are known.** `sgr show a b c --body` returns every symbol in one call.
- **Batch independent lookups.** Each extra round trip costs an agent the whole conversation again.
- **Read large functions in parts** with `source --find` or `source --lines`, rather than the whole body.
- **Prefer `--compact`** for graph queries when confidence and call sites matter.
- **Use `--format mermaid` to show people a graph.** `path`, `trace`, `impact` and `flow` can answer with a [diagram](commands.md#diagrams) for a pull request or an issue.
- **Use plain text search for plain text.** Literal strings, log messages and config values outside code are faster to find with grep.

Every response stays well under 10,000 tokens, and truncation is always explicit: a long result prints a cursor to continue from.

## Measured effect

In a small pilot (six questions, 30 sessions per tool, one model), agents using Saguri spent 39% fewer tokens than with Graphify and 58% fewer than with CodeGraph, and answered more questions fully correctly. It is a pilot, not a general claim: see [Benchmarks](comparison.md#agent-cost) and its limits before quoting it.
