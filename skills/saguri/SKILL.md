---
name: saguri
description: Explore indexed code behavior, callers, framework hooks, call paths and change impact with task-specific Saguri commands.
---

Pick the command that answers the missing fact; there is no mandatory first step. Use text search for literal text and config values.

- Unknown entry point only: `sgr brief <task words and names>`; returns graph context, small bodies and IDs to reuse. When the question names the symbols, skip brief and use show.
- Direct callers: `sgr refs <symbol>`; callees and the hook callbacks it registers: `--callees`; `--provenance first_party` for project code only.
- Multi-hop from one symbol: `sgr trace <symbol>` (`--up` for callers), with hook registrations made along the way; keep `--depth`/`--limit` small.
- How A reaches B: `sgr path <from> <to>`, including framework hops.
- What a change could affect: `sgr impact <symbol>`, including hook dispatch.
- Handlers, priorities and firing sites of a hook: `sgr hook <name>`.
- Framework registrations, routes, schema: `sgr entity --name|--kind|--framework`.
- Stored execution flows: `sgr flow --symbol <entry>`.
- Known symbols: `sgr show <a> <b> ... --body`. Batch every symbol you need in one call. Declarations that fit return full source; very large ones return an outline of branches, exits and calls with line numbers.
- Read part of a large body: `sgr source <symbol> --lines <start>-<end>` for lines picked from the outline, `--find "identifier|other"` for matching windows, or `--tail`.
- Freshness: `sgr status` (`--verify` checks disk); no index: `sgr index <repo>`.

Each call costs a full round trip, so fewer, batched calls beat many small ones. Read only the lines a fact needs: start from `show --body`, use its outline to pick ranges, and do not re-read lines already shown. Graph edges establish relationships; branches, return values, exceptions and ordering need source. Empty or truncated graph results do not prove absence. Confidence below 0.5 is not an answer.

In the answer, keep the concrete facts the evidence established: for each function on the explained path, what it returns or produces (a closure, response object or ID kind) and any record it writes with exact fields or IDs, even if not asked. Drop narration before these when shortening. For unusual inputs, follow the exact operations the code performs, such as a call or an instanceof check, and the error they raise.

Output: `--compact` for graph results (refs, trace, path, impact, hook, flow); `--json` for full records; `--format mermaid` for a path, trace, impact or flow diagram to show people; `--budget` caps tokens; `--cursor` continues truncated results.
