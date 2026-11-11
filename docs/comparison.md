# Saguri vs Graphify vs CodeGraph

How Saguri compares with Graphify and CodeGraph 1.6.2 on accuracy for WordPress and Frappe work, local build cost and agent token cost. All numbers are measured, small-sample and local. Read the [limits](#limits-and-what-is-not-claimed) before quoting them.

The measurements come from two points in time:

- **WordPress and Frappe accuracy:** Saguri 0.2.0 against Graphify 0.9.102, November 2026.
- **Build speed, framework features, call-target accuracy and agent cost:** Saguri 0.1.0 against Graphify 0.9.82, October 2026. These have not been rerun on 0.2.0. See [what 0.2.0 may change](#what-020-may-change).

Saguri, Graphify and CodeGraph all build a local code graph that an agent queries instead of reading files. They differ in what they extract, how they hand results to a model and how they stay fresh.

| | Saguri | Graphify | CodeGraph |
| --- | --- | --- | --- |
| Framework facts | WordPress hooks, REST routes, Frappe doctypes and events, config entities | none ([checked](#framework-and-cluster-features)) | none (hook strings appear only as variables) |
| Flows and clusters | flows and clusters built at index time | communities only | none |
| Agent interface | CLI plus generated skill | explain/path CLI | MCP server |
| Freshness | run `sgr index` | watcher | watcher |
| Model calls or embeddings | none | none (code-only mode) | none |

## Summary

- **WordPress and Frappe accuracy:** across five blind rounds of questions on repositories Saguri had not been tuned on, Saguri answered 157 of 241, against 60 for Graphify and 73 for CodeGraph. 327 of 330 sampled Saguri claims were correct. See [WordPress and Frappe accuracy](#wordpress-and-frappe-accuracy).
- **Build time (0.1.0):** Saguri has the fastest median cold build on FastAPI, Results and Frappe. CodeGraph is faster on WordPress and Features. Graphify is slower than Saguri on all five inputs.
- **Incremental update (0.1.0):** Saguri is fastest or tied on every no-op and most edits. Graphify is 2–11× slower. CodeGraph is faster than Saguri only on the WordPress one-file edit.
- **Call-target accuracy (0.1.0):** Saguri 46 of 55 correct with 0 wrong, against Graphify 21 and CodeGraph 42.
- **Agent token cost (0.1.0):** in a concurrent run of all three tools, Saguri used 1.41M tokens against Graphify's 2.50M and CodeGraph's 3.40M, with 28/30 fully correct answers against 23 and 27. It has the lowest median tokens on all six questions. Its one accuracy gap is fastapi-encoder, 4/5 against 5/5 for the others. See [Agent cost](#agent-cost).
- **Memory (0.1.0):** Saguri beats Graphify on four of five inputs. On the tiny Results repo Saguri peaks at 110 MiB against Graphify's 69 MiB.

## WordPress and Frappe accuracy

Questions about real WordPress plugins, a classic theme, Frappe apps and WordPress plugins. Method and task files are in [`benchmarks/elementary`](../benchmarks/elementary/README.md).

- **Blind questions:** agents wrote each question from the source alone, without seeing any tool's output. Each key lists file:line evidence, required patterns and, where useful, forbidden patterns that catch wrong answers.
- **Audited keys:** a separate agent re-checked every key against the source before any tool ran.
- **Frozen snapshot:** Saguri was frozen before grading. Graphify 0.9.102 and CodeGraph 1.6.2 ran the same questions through their nearest commands, graded by the same harness.

### Blind results (before any fix for that round)

| Round | Code | Saguri | Graphify | CodeGraph |
| --- | --- | ---: | ---: | ---: |
| 1 | WordPress plugins (two-factor, nginx-helper, plugin-check) | **29**/50 | 7 | 12 |
| 2 | WordPress plugins (health-check, S3-Uploads, wordpress-importer) | **36**/43 | 9 | 7 |
| 3 | WordPress plugins (duplicate-post, wp-super-cache, wp-redis) | **38**/44 | 16 | 16 |
| 4 | Frappe apps and WordPress plugins (helpdesk, gameplan, private-plugin-a, private-plugin-b) | **26**/58 | 14 | 19 |
| 5 | Frappe apps and a classic theme (crm, insights, Twenty Twenty) | **28**/46 | 14 | 19 |
| **Total** | | **157/241** (65%) | 60 (25%) | 73 (30%) |

Saguri led every round. Its weakest round was round 4, at 26 of 58 on Frappe apps and migration tooling.

**Precision:** an independent agent checked 330 concrete claims sampled from Saguri's answers against the source, and 327 were correct. The 3 wrong ones were WP-CLI subcommands produced by protected helpers. 0.2.0 fixes them.

### Saguri 0.2.0 on the same sets (tuning numbers, not blind)

After a round was graded, its misses guided fixes, so these scores show what the fixes recovered. They do not show accuracy on new code.

| Set | Score |
| --- | ---: |
| Elementary audit | 27/27 |
| Held-out audit questions | 20/20 |
| Round 1 | 48/50 |
| Round 2 | 39/43 |
| Round 3 | 44/44 |
| Round 4 | 51/58 |
| Round 5 | 40/46 |

A new blind round is needed to show whether these fixes generalise.

## Build and update speed

Measured on Saguri 0.1.0 with Graphify 0.9.82.

Three repetitions, serial runs with rotating tool order, identical source bytes in isolated copies, fresh caches. Saguri's build includes flows, clusters and full-text search; Graphify runs deterministic code-only extraction with communities; CodeGraph uses its default init. The feature sets are not identical.

### Cold build (seconds, lower is better)

| Repo | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| wordpress | 16.03 | 18.12 | **7.26** |
| fastapi | **2.12** | 7.22 | 3.97 |
| results | **0.18** | 0.46 | 0.65 |
| frappe | **11.40** | 21.99 | 15.15 |
| features | 0.64 | 0.71 | **0.59** |

### Incremental update (seconds)

| Repo / change | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| wordpress one-file | 3.80 | 7.43 | **2.16** |
| wordpress ten-file | 4.81 | 8.63 | **4.36** |
| wordpress no-op | **0.71** | 6.58 | 0.73 |
| fastapi one-file | **0.64** | 3.45 | 1.19 |
| frappe one-file | **3.07** | 9.01 | 4.56 |
| frappe no-op | **0.69** | 8.02 | 0.82 |
| results one-file | **0.17** | 0.30 | 0.48 |

Saguri's no-op run skips graph writes after verifying file hashes.

Saguri's WordPress build runs at 580–602 MiB peak with four parser workers. Eight workers cut large-repo time 2–5% for 18–30% more memory, so the default stays at four.

### Why Saguri builds quickly

- Parsing uses native Tree-sitter bindings on Node, so the tiny Results repo peaks at 110 MiB.
- Parsing of the next batch overlaps writing of the current one.
- Cluster bookkeeping, resolver tables and reference inserts are batched and reused, and a no-op run skips graph writes after verifying file hashes.
- The working graph is mutable by default. `index --canonical` publishes the byte-identical artifact and costs extra whole-graph work.
- Identical flow signatures are deduplicated before clustering, so repos with many near-identical third-party-dominated flows do not fall into one oversized bucket.
- `index: false` provenance rules skip bundled plugins and themes. Third-party code is 71–97% of symbols in the five WordPress site repositories measured, so this should cut index size and time substantially. The savings have not yet been measured.

## Framework and cluster features

Measured on Saguri 0.1.0. A small check on the two bundled demos (`demos/wordpress`, `demos/frappe`), run with Graphify 0.9.82 (`graphify update`, code-only) and CodeGraph 1.6.2 (`init`) on the same files. The demos are tiny, so this shows which feature exists, not how well it scales. Each tool also ran through its own query commands (`path`, `explain`, `query`, `node`, `explore`).

| Question | Saguri | Graphify | CodeGraph |
| --- | --- | --- | --- |
| WordPress: JS `submitInvoice` to PHP `notify_accounting` (REST call, then a hook) | path found | no path, even undirected | no path; `explore` returns the three PHP functions with source but no JS link |
| WordPress: who handles hook `invoice_saved`? | handler `notify_accounting`, firing site `save_invoice`, registration line | no node for the hook | no result |
| WordPress: REST route, cron event, CLI command, option, meta, script, block, outbound API host | each stored as a queryable entity | not extracted | not extracted |
| Frappe: JS `syncInvoice` to Python `sync_invoice` | path found | no path, even undirected | no path |
| Frappe: doctypes, doc events, scheduled jobs, client scripts | each stored as an entity | doctype class and `on_submit` method found; hooks and jobs not | doctype class found; `hooks.py` entries appear only as variables holding strings |
| Execution flows | stored flows, grouped into families | none | none |
| Clusters | flow families and graph communities | graph communities (7 nodes in 2 communities here) | none |

What this means: Graphify and CodeGraph resolve ordinary calls inside a file but do not model WordPress hooks, REST routes or Frappe dispatch, so cross-language and hook paths need the agent to read files. Graphify's communities are a different thing from Saguri's flow families: they group nodes by edge density, not by shared execution behaviour. The Saguri path is only as good as its framework packs; a framework without a pack gets only ordinary call resolution.

Not checked: Graphify's LLM semantic extraction (it needs an API key and was excluded to keep every tool offline), CodeGraph features beyond its CLI, and behaviour on larger WordPress or Frappe codebases.

## Call-target accuracy

Measured on Saguri 0.1.0 with Graphify 0.9.82. 55 fixed real-source call sites, including 7 where the correct answer is to abstain. A site fails if it misses the target or adds a wrong one.

| Outcome | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| correct | **46** | 21 | 42 |
| abstained | 7 | 7 | 6 |
| missed | 2 | 20 | 3 |
| wrong | **0** | 7 | 3 |
| overreached | 0 | 0 | 1 |

On a separate 23-site ambiguity and builtin trap corpus, Saguri gets 23/23, Graphify 13/23 and CodeGraph 14/23. Saguri's two misses on the 55 sites are inherited PHP trait methods.

## Agent cost

All three tools ran together on Saguri 0.1.0 and Graphify 0.9.82: six source-grounded questions (two WordPress, two FastAPI, two TypeScript Results) on Luna 6 (`gpt-6-luna`) at high reasoning effort, five repetitions each, 30 sessions per tool and 90 in total. Each question has a five-fact rubric, and an answer counts as fully correct only if it covers all five facts without a false claim. Totals are provider-reported across every model and tool cycle, including fallback source reads. Cached input is a subset of input and is not added again. Cost is an estimate at Standard API rates ($0.10/M input, $0.01/M cached input, $0.50/M output).

| | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| Fully correct | **28/30** | 23/30 | 27/30 |
| Facts covered | **149/150** | 142/150 | 147/150 |
| Total tokens | **1.41M** | 2.50M | 3.40M |
| Median tokens per session | **44.7k** | 71.9k | 70.7k |
| Estimated cost | **$0.051** | $0.075 | $0.117 |
| Tool calls per session | **2.2** | 4.6 | 2.6 |

Saguri used 44% fewer total tokens than Graphify and 59% fewer than CodeGraph. CodeGraph is close to Saguri on the small TypeScript questions but expensive on wp-save-hooks, where a single call returns a large block of source.

Median tokens per session by question (fully correct out of 5 in brackets):

| Question | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| wp-save-hooks | **46k** (5) | 110k (5) | 305k (5) |
| wp-taxonomy | **45k** (4) | 57k (0) | 83k (2) |
| fastapi-request | **63k** (5) | 102k (5) | 145k (5) |
| fastapi-encoder | **28k** (4) | 55k (5) | 48k (5) |
| results-promise | **41k** (5) | 101k (3) | 46k (5) |
| results-safe-call | **40k** (5) | 65k (5) | 45k (5) |

Cost tracks the number of tool calls and the size of each returned block, not the code a session ends up needing: each extra call re-sends the whole conversation. Saguri batches symbols into one `show` call, returns the full body when it fits and an outline when it does not, and reads bounded `--lines` ranges, so most sessions need two calls.

## What 0.2.0 may change

The 0.1.0 sections above were not rerun. Changes in 0.2.0 that can move them:

- **Vue parsing:** `.vue` single-file components are now parsed. On Frappe crm (381 `.vue` files), a cold index went from about 2.6 s to 3.0 s and the index from about 19 MB to 30 MB. Repos without Vue files are unaffected by this.
- **Heuristic edges by default:** virtual dispatch (confidence 0.6), override dispatch (0.7) and a labelled 0.3 path fallback. These add call targets, so call-target results can move in either direction.
- **More calls counted:** stored callables, `frappe.enqueue` and frontend calls to whitelisted server methods now count as calls in `refs` and `impact`. Answers can get longer, which affects agent token cost.
- **Faster stages:** secret scanning is now linear, test-fact pruning is cheaper, and identity comes from one `git status` process.

## Limits and what is not claimed

- **WordPress and Frappe rounds.** Grading is pattern-based: an answer passes when the required patterns appear and no forbidden pattern does. Graphify and CodeGraph ran through their nearest commands (`explain`, `query`, `affected`; `callees`, `callers`, `explore`), which do not map one-to-one onto Saguri's commands. Each round was blind only once; later scores on the same set are tuning results. The precision sample covers Saguri only.
- **One model, six questions.** Thirty sessions per tool on one model and effort setting is a pilot, not a population estimate or a cost-reduction claim for other models or tasks. Per-question results vary, and cache warmth changes uncached counts between runs.
- **Grading.** Answers were graded against fixed five-fact rubrics by a single model reviewer that did not see which tool produced each answer. The grading is strict on some facts and lenient on others (for example, paraphrases of function names were accepted). It is not a human review.
- **Unequal guidance.** Saguri's skill tells the agent to keep return values and written fields in answers. Graphify and CodeGraph received no equivalent, so part of Saguri's accuracy lead may come from the instruction. Equalising this needs a rerun.
- **Weak spots.** wp-taxonomy is the hardest question for every tool: the common miss is never naming the `object_id` and `term_taxonomy_id` insert (Saguri 4/5, CodeGraph 2/5, Graphify 0/5). One Saguri fastapi-encoder answer made a false claim about which options reach the recursion.
- **Scope.** Static analysis only, no editing tasks and no long conversations. The call-target labels are a diagnostic sample, not whole-repo accuracy. Dollar figures are estimates at API list prices, not quota or subscription savings.
- **Freshness.** Saguri requires an explicit `sgr index`. Graphify and CodeGraph offer watchers. Watcher-to-query latency was not measured.
- **Unmeasured Saguri changes.** Flow clustering was reworked for quality (specificity weighting, every-pair matching). It improved the partition's design but not a measured accuracy gain, and the clustering stage is about 4% slower than the old code on the retained WordPress graph (1.06s against 1.03s). Labelled evaluation needs a labelled real repository.

## Reproduce

```sh
mkdir -p benchmarks/output/three-tool-benchmark/tools
npm install --prefix benchmarks/output/three-tool-benchmark/tools --no-audit --no-fund @colbymchenry/codegraph@1.6.2
python3 scripts/benchmark-three-tools.py --reps 3
python3 scripts/benchmark-agent-tokens.py --reps 5 --model gpt-6-luna --effort high --arms saguri,graphify,codegraph
```

For the WordPress and Frappe rounds, `<corpora-root>/<tool>/<repo>` holds an indexed copy of each repository. The repositories and their `results.json` files are not committed.

```sh
python3 benchmarks/elementary/run.py <corpora-root> out.json --tools saguri,graphify,codegraph --tasks benchmarks/elementary/round5/tasks-round5.json
```

Questions and rubrics for the agent-cost pilot are in `benchmarks/token-tasks.json`. The indexes come from `--indexes-from <three-tool-benchmark dir>`. Graphify 0.9.82 and Node 24+ must be installed, and the agent runner needs a signed-in Codex CLI. Raw measurement JSON and the internal reports stay in the gitignored `.docs/` directory.
