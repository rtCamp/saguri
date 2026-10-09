---
name: saguri
description: Use for structural questions in unfamiliar or large repos, framework hooks and events, and impact analysis.
---

Start structural exploration with `sgr brief <task>`. Reuse returned IDs and file coordinates. Signatures and summaries come from source and author comments. Confidence below 0.5 is never an answer.

Use text search for literal text, known-name lookup, and config values. If no index exists, run `sgr index <repo>`. Check `sgr status` for freshness.

- `sgr brief <query>`: START HERE for most tasks. Given a task description, returns a token-budgeted slice of the graph: matching symbols with their signatures, docs and inline source where small, one hop of callers and callees, plus any framework hooks or entities named in the task. One call instead of eight.
- `sgr refs <symbol>`: Callers or callees with file coordinates and confidence. Defaults to callers.
- `sgr trace <symbol>`: Breadth-first execution trace with confidence products, depth and fan-out caps.
- `sgr path <from> <to>`: Shortest execution path across calls and registered framework hops.
- `sgr impact <symbol>`: What could break if this symbol changes. Reverse reachability over control flow including hook dispatch, so a handler's blast radius includes everything that fires its hook. Results are ranked by distance.
- `sgr hook <name>`: Every handler of a framework hook, ordered by priority, plus every site that fires it. WordPress actions and filters resolve to their handlers by priority, across plugin, theme and core boundaries. Frappe doc_events and scheduler_events resolve from hooks.py to their handler functions, and DocTypes link to their controller classes. Pattern hooks such as "save_post_*" are matched too.
- `sgr entity`: Framework entities registered in this repository. Filter by name, kind or framework. Known kinds: "post_type", "taxonomy", "rest_route", "shortcode", "block", "cron_event", "doctype", "doc_event".
- `sgr flow`: Execution flows and clusters. Export includes membership fingerprints for Consumer.
- `sgr show <symbol>`: Full detail for one symbol, including its signature, doc comment, and full source when the declaration is small enough to inline — which avoids a file read entirely.
- `sgr status`: Index freshness and size. Call this if results look wrong — a stale index is the usual cause, and `stale: true` means the graph was indexed after it was last resolved. `references` splits every reference by confidence — `ambiguous` ones are a recorded candidate list, not an answer, so do not treat them as facts. `unresolved` says why the rest did not resolve: builtins, runtime globals, calls into a named dependency, and names nothing here declares.

Use `--json` for structured output, `--budget` for a token budget, and `--cursor` to continue truncated results. `sgr trace <symbol> --up` traces callers; `sgr refs <symbol> --callees` follows outgoing calls. `sgr flow --export --json --changed` exports changed clusters.
