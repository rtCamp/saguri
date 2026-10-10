---
name: saguri
description: Structural code exploration, framework hooks, call paths and impact.
---

For unfamiliar structure, start with `sgr brief <task>`; include the relevant symbol names. Brief includes small function bodies. For a known symbol, use `sgr show <name> --body` directly. Reuse returned IDs or names.

If a body is not stored, use `sgr source <symbol> --find "identifier|other_identifier"` for short matching windows. Separate literal patterns with |; spaces and commas belong to a pattern. For final branches use `sgr source <symbol> --tail --lines 120 --budget 1200`. Read enough enclosing context to verify conditions; request more only for missing facts. Avoid whole large functions/files/docstrings and repeated evidence. Batch independent lookups in one shell call. Stop when sufficient implementation evidence is available. Check `sgr status` only when freshness is in question; `--verify` checks disk changes. If no index exists, run `sgr index <repo>`.

- `sgr brief <query>`: START HERE for most tasks.
- `sgr refs <symbol>`: Callers or callees with file coordinates and confidence.
- `sgr trace <symbol>`: Breadth-first execution trace with confidence products, depth and fan-out caps.
- `sgr path <from> <to>`: Shortest execution path across calls and registered framework hops.
- `sgr impact <symbol>`: What could break if this symbol changes.
- `sgr hook <name>`: Every handler of a framework hook, ordered by priority, plus every site that fires it.
- `sgr entity`: Framework entities registered in this repository.
- `sgr flow`: Stored execution flows and clusters.
- `sgr show <symbol>`: Full detail for one symbol, including its signature, doc comment, and full source when the declaration is small enough to inline — which avoids a file read entirely.
- `sgr source <symbol>`: Bounded source excerpts inside an indexed declaration; literal find terms select nearby lines.
- `sgr status`: Index freshness and size.

Default text deduplicates signatures already present in source. For graph evidence (refs, trace, path, hook, flow), use `--compact`: JSON tables share common fields and list columns once; each row retains confidence, relationships and call sites. Use `--json` for conventional full records. Do not combine these flags. `--budget` bounds approximate output tokens; `--cursor` continues truncated results. `sgr trace <symbol> --up` traces callers; `sgr refs <symbol> --callees` follows outgoing calls. Confidence below 0.5 is not an answer. Use text search for literal text and config values.
