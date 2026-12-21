# Benchmarks

How Saguri 1.0.0 compares with Graphify 0.9.102 and CodeGraph 1.6.2, two other local code-graph tools for coding agents. All three were measured in November 2026 on the same machine and the same code. The numbers are real but small-sample: read the [limits](#limits-and-what-is-not-claimed) before quoting them.

| | Saguri | Graphify | CodeGraph |
| --- | --- | --- | --- |
| Framework facts | WordPress hooks, REST routes, Frappe doctypes and events, config entities | none ([checked](#framework-and-cluster-features)) | none |
| Flows and clusters | built at index time | communities only | none |
| Agent interface | CLI plus generated skill | CLI | MCP server |
| Freshness | run `sgr index` | watcher | watcher |
| Model calls or embeddings | none | none (code-only mode) | none |

## Summary

- **WordPress and Frappe questions:** Saguri answered 131 of 183 blind questions, against 46 for Graphify and 54 for CodeGraph. All 260 sampled Saguri claims were correct.
- **Call targets:** Saguri resolved 48 of 55 real call sites with none wrong, and correctly declined the other 7.
- **Agent cost:** agents using Saguri spent 39% fewer tokens than with Graphify and 58% fewer than with CodeGraph, and answered more questions fully correctly.
- **Build speed and memory:** Saguri builds fastest on FastAPI, Frappe and Results and uses less than half CodeGraph's memory. On WordPress core, CodeGraph builds about three times faster and reindexes faster.

## WordPress and Frappe accuracy

Questions about real WordPress plugins, a classic theme and Frappe apps, none of which Saguri had been tuned on. Each question was written from the source alone, with an answer key of file and line evidence that a separate reviewer re-checked before any tool ran. All three tools were graded by the same harness.

| Code | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| WordPress plugins: two-factor, nginx-helper, plugin-check | **29**/50 | 7 | 12 |
| WordPress plugins: health-check, S3-Uploads, wordpress-importer | **36**/43 | 9 | 7 |
| WordPress plugins: duplicate-post, wp-super-cache, wp-redis | **38**/44 | 16 | 16 |
| Frappe CRM, Frappe Insights and the Twenty Twenty theme | **28**/46 | 14 | 19 |
| **Total** | **131/183** (72%) | 46 (25%) | 54 (30%) |

An independent reviewer checked 260 concrete claims sampled from Saguri's answers against the source. All 260 were correct.

## Call-target accuracy

55 real call sites from the benchmark repositories, including 7 where the right answer is to say the target can't be known statically. A site fails if the tool misses the target or names a wrong one.

| Outcome | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| Correct | **48** | 21 | 42 |
| Correctly declined | 7 | 7 | 6 |
| Missed | 0 | 27 | 3 |
| Wrong | **0** | 0 | 3 |
| Overreached | 0 | 0 | 1 |

On a separate set of 23 deliberately ambiguous calls, Saguri got 23, Graphify 13 and CodeGraph 14.

## Agent cost

Six questions about WordPress, FastAPI and a TypeScript library, five runs each per tool, on one model (Luna 6 at high reasoning effort). An answer counts as fully correct only if it covers all five facts in its rubric without a false claim. Answers were graded blind by model reviewers that checked the source.

| | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| Fully correct | **29/30** | 23/30 | 24/30 |
| Total tokens | **1.69M** | 2.76M | 4.04M |
| Median tokens per session | **49.2k** | 90.8k | 55.3k |
| Tool calls per session | **2.5** | 4.5 | 2.9 |
| Estimated cost (API list price) | **$0.064** | $0.083 | $0.129 |

Median tokens per session by question, with fully correct answers in brackets (out of 5, or 15 for the taxonomy question, which was rerun):

| Question | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| WordPress: save hooks | **48k** (5) | 105k (5) | 337k (5) |
| WordPress: taxonomy | **49k** (14/15) | 75k (13/15) | 56k (13/15) |
| FastAPI: request handling | **85k** (5) | 144k (1) | 243k (2) |
| FastAPI: JSON encoder | 62k (4) | 64k (4) | **53k** (4) |
| TypeScript: promise results | **46k** (5) | 97k (4) | 48k (5) |
| TypeScript: safe calls | **46k** (5) | 74k (5) | 50k (5) |

Cost follows the number of tool calls, because each call re-sends the conversation. Saguri answers most questions in two calls by returning several symbols at once and keeping output bounded.

## Build speed and memory

Inputs are WordPress core, FastAPI, Frappe and Results (a small TypeScript library) at fixed commits. Three runs each, from a cold cache. Saguri's build includes flows, clusters and search, so the tools don't do identical work.

Cold build, in seconds:

| Repository | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| WordPress | 17.03 | 16.22 | **5.70** |
| FastAPI | **2.26** | 6.98 | 3.25 |
| Frappe | **12.24** | 18.36 | 12.64 |
| Results | **0.24** | 0.51 | 0.56 |

Peak memory during a cold build, in MiB:

| Repository | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| WordPress | 756 | **739** | 1802 |
| FastAPI | **341** | 581 | 931 |
| Frappe | **624** | 675 | 1984 |
| Results | 103 | **70** | 442 |

Reindexing after an edit:

| Change | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| WordPress, one file | 5.19 | 8.51 | **1.98** |
| WordPress, ten files | 6.06 | 9.53 | **3.31** |
| WordPress, nothing changed | 0.83 | 7.83 | **0.66** |
| FastAPI, one file | **0.96** | 3.82 | 0.97 |
| FastAPI, nothing changed | **0.25** | 2.77 | 0.36 |
| Frappe, one file | **3.67** | 10.24 | 4.02 |
| Frappe, ten files | **4.21** | 10.54 | 5.77 |
| Frappe, nothing changed | 0.74 | 7.67 | **0.54** |
| Results, one file | **0.24** | 0.30 | 0.42 |

On a large WordPress site, mark bundled plugins and themes with `index: false` in [ownership rules](configuration.md#ownership-rules) to cut build time.

## Framework and cluster features

All three tools ran on the bundled demos (`demos/wordpress`, `demos/frappe`) through their own query commands. The demos are tiny, so this shows which features exist, not how well they scale.

| Question | Saguri | Graphify | CodeGraph |
| --- | --- | --- | --- |
| WordPress: JS `submitInvoice` to PHP `notify_accounting` (REST call, then a hook) | path found | no path | no path |
| WordPress: who handles hook `invoice_saved`? | handler, firing site and registration line | no result | no result |
| WordPress: REST routes, cron events, CLI commands, options, meta, scripts, blocks | each queryable | not extracted | not extracted |
| Frappe: JS `syncInvoice` to Python `sync_invoice` | path found | no path | no path |
| Frappe: doctypes, doc events, scheduled jobs | each queryable | doctype class and `on_submit` method; hooks and jobs not | doctype class; `hooks.py` entries only as strings |
| Execution flows | stored and grouped | none | none |

Graphify and CodeGraph resolve ordinary calls but don't model hooks, REST routes or Frappe dispatch, so the agent has to read files to follow them. Saguri's framework support is only as good as its packs: a framework without one gets ordinary call resolution.

## Limits and what is not claimed

- **Small samples.** The agent-cost results are one model and six questions, 30 sessions per tool: a pilot, not a general cost-reduction claim.
- **Automated grading.** Answers were graded by patterns and model reviewers checking the source, not by people.
- **Nearest commands.** Graphify and CodeGraph ran through their closest equivalents to Saguri's commands, which don't map one-to-one.
- **Unequal guidance.** Saguri's generated skill tells the agent how to answer, and the other tools had no equivalent. Part of Saguri's accuracy lead may come from that.
- **Scope.** Static questions only: no editing tasks or long sessions. Dollar figures are estimates at API list prices, not subscription savings.
- **Freshness.** Saguri needs an explicit `sgr index`, while Graphify and CodeGraph watch for changes.
