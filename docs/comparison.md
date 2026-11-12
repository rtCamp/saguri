# Saguri vs Graphify vs CodeGraph

How Saguri 0.2.0 compares with Graphify 0.9.102 and CodeGraph 1.6.2 on accuracy for WordPress and Frappe work, call-target accuracy, local build cost and agent token cost. Every section was measured in November 2026 on the same versions. All numbers are measured, small-sample and local. Read the [limits](#limits-and-what-is-not-claimed) before quoting them.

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
- **Call-target accuracy:** Saguri 48 of 55 correct with 0 wrong, and the other 7 correctly abstained. Graphify got 21 and CodeGraph 42, with 3 wrong.
- **Agent token cost:** Saguri used 1.69M tokens against Graphify's 2.76M and CodeGraph's 4.04M, with 29/30 fully correct answers against 23 and 24. It has the lowest median tokens on five of six questions; CodeGraph is lower on fastapi-encoder. See [Agent cost](#agent-cost).
- **Build time:** Saguri has the fastest median cold build on FastAPI, Results, Frappe and Features. On WordPress, CodeGraph is about three times faster and Graphify is slightly faster.
- **Incremental update:** Saguri is fastest on every FastAPI, Results and Features update and on Frappe edits. CodeGraph is faster on every WordPress update and on the Frappe no-op and restore. Graphify is slower than Saguri on every update.
- **Memory:** Saguri peaks lower than CodeGraph on all five inputs and lower than Graphify on three. Graphify is lower on Results (70 against 103 MiB) and about level on WordPress (739 against 756 MiB).

## WordPress and Frappe accuracy

Questions about real WordPress plugins, a classic theme, Frappe apps and WordPress plugins. Method and task files are in [`benchmarks/elementary`](../benchmarks/elementary/README.md).

- **Blind questions:** agents wrote each question from the source alone, without seeing any tool's output. Each key lists file:line evidence, required patterns and, where useful, forbidden patterns that catch wrong answers.
- **Audited keys:** a separate agent re-checked every key against the source before any tool ran.
- **Frozen snapshot:** Saguri was frozen before grading. Graphify and CodeGraph ran the same questions through their nearest commands, graded by the same harness.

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

## Call-target accuracy

55 fixed real-source call sites across the five build inputs, including 7 where the correct answer is to abstain. A site fails if it misses the target or adds a wrong one.

| Outcome | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| correct | **48** | 21 | 42 |
| abstained | 7 | 7 | 6 |
| missed | 0 | 27 | 3 |
| wrong | **0** | 0 | 3 |
| overreached | 0 | 0 | 1 |

Saguri handles every site in every repository. CodeGraph matches it on FastAPI, Results and Frappe; its wrong targets are all in WordPress. On a separate 23-site ambiguity and builtin trap corpus, Saguri gets 23/23, Graphify 13/23 and CodeGraph 14/23.

## Build and update speed

Three repetitions, serial runs with rotating tool order, identical source bytes in isolated copies, fresh caches. Inputs are clean exports of each repository at a fixed commit. Saguri's build includes flows, clusters and full-text search; Graphify runs deterministic code-only extraction with communities; CodeGraph uses its default init. The feature sets are not identical.

### Cold build (seconds, lower is better)

| Repo | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| wordpress | 17.03 | 16.22 | **5.70** |
| fastapi | **2.26** | 6.98 | 3.25 |
| results | **0.24** | 0.51 | 0.56 |
| frappe | **12.24** | 18.36 | 12.64 |
| features | **0.41** | 0.67 | 0.47 |

### Incremental update (seconds)

| Repo / change | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| wordpress one-file | 5.19 | 8.51 | **1.98** |
| wordpress ten-file | 6.06 | 9.53 | **3.31** |
| wordpress no-op | 0.83 | 7.83 | **0.66** |
| fastapi one-file | **0.96** | 3.82 | 0.97 |
| fastapi no-op | **0.25** | 2.77 | 0.36 |
| frappe one-file | **3.67** | 10.24 | 4.02 |
| frappe ten-file | **4.21** | 10.54 | 5.77 |
| frappe no-op | 0.74 | 7.67 | **0.54** |
| results one-file | **0.24** | 0.30 | 0.42 |

Saguri's no-op run skips graph writes after verifying file hashes. On WordPress, about 6.4 s of the cold build is resolution, mostly receiver-typed calls; that stage is the main gap to CodeGraph.

### Peak memory (MiB, cold build)

| Repo | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| wordpress | 756 | **739** | 1802 |
| fastapi | **341** | 581 | 931 |
| results | 103 | **70** | 442 |
| frappe | **624** | 675 | 1984 |
| features | **188** | 412 | 417 |

### Why Saguri builds quickly

- Parsing uses native Tree-sitter bindings on Node, so the tiny Results repo peaks at about 100 MiB.
- Parsing of the next batch overlaps writing of the current one.
- Cluster bookkeeping, resolver tables and reference inserts are batched and reused, and a no-op run skips graph writes after verifying file hashes.
- The working graph is mutable by default. `index --canonical` publishes the byte-identical artifact and costs extra whole-graph work.
- Identical flow signatures are deduplicated before clustering, so repos with many near-identical third-party-dominated flows do not fall into one oversized bucket.
- `index: false` provenance rules skip bundled plugins and themes. Third-party code is 71–97% of symbols in the five WordPress site repositories measured, so this should cut index size and time substantially. The savings have not yet been measured.

## Framework and cluster features

A small check on the two bundled demos (`demos/wordpress`, `demos/frappe`), run with Graphify (`graphify extract --code-only`) and CodeGraph (`init`) on the same files. The demos are tiny, so this shows which feature exists, not how well it scales. Each tool also ran through its own query commands (`path`, `explain`, `query`, `node`, `explore`).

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

## Agent cost

All three tools ran together: six source-grounded questions (two WordPress, two FastAPI, two TypeScript Results) on Luna 6 (`gpt-6-luna`) at high reasoning effort, five repetitions each, 30 sessions per tool and 90 in total. Each tool queried the indexes from the first cold build above. Each question has a five-fact rubric, and an answer counts as fully correct only if it covers all five facts without a false claim. Totals are provider-reported across every model and tool cycle, including fallback source reads. Cached input is a subset of input and is not added again. Cost is an estimate at Standard API rates ($0.10/M input, $0.01/M cached input, $0.50/M output).

| | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| Fully correct | **29/30** | 23/30 | 24/30 |
| Facts covered | **149/150** | 143/150 | 144/150 |
| Total tokens | **1.69M** | 2.76M | 4.04M |
| Median tokens per session | **49.2k** | 90.8k | 55.3k |
| Estimated cost | **$0.064** | $0.083 | $0.129 |
| Tool calls per session | **2.5** | 4.5 | 2.9 |

Saguri used 39% fewer total tokens than Graphify and 58% fewer than CodeGraph. CodeGraph is close to Saguri on the small TypeScript questions but expensive on wp-save-hooks and fastapi-request, where a single call returns a large block of source.

Median tokens per session by question (fully correct out of 5 in brackets; wp-taxonomy out of 15):

| Question | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| wp-save-hooks | **48k** (5) | 105k (5) | 337k (5) |
| wp-taxonomy | **49k** (14/15) | 75k (13/15) | 56k (13/15) |
| fastapi-request | **85k** (5) | 144k (1) | 243k (2) |
| fastapi-encoder | 62k (4) | 64k (4) | **53k** (4) |
| results-promise | **46k** (5) | 97k (4) | 48k (5) |
| results-safe-call | **46k** (5) | 74k (5) | 50k (5) |

Cost tracks the number of tool calls and the size of each returned block, not the code a session ends up needing: each extra call re-sends the whole conversation. Saguri batches symbols into one `show` call, returns the full body when it fits and an outline when it does not, and reads bounded `--lines` ranges, so most sessions need two calls. fastapi-encoder shows the other side: Saguri sessions that made one call used 31k tokens, while those that made three used 62–65k with similar output sizes.

## Limits and what is not claimed

- **WordPress and Frappe rounds.** Grading is pattern-based: an answer passes when the required patterns appear and no forbidden pattern does. Graphify and CodeGraph ran through their nearest commands (`explain`, `query`, `affected`; `callees`, `callers`, `explore`), which do not map one-to-one onto Saguri's commands. Each round was blind only once; later scores on the same set are tuning results. The precision sample covers Saguri only.
- **One model, six questions.** Thirty sessions per tool on one model and effort setting is a pilot, not a population estimate or a cost-reduction claim for other models or tasks. Per-question results vary, and cache warmth changes uncached counts between runs.
- **Grading.** Agent-cost answers were shuffled and graded against fixed five-fact rubrics by three model reviewers, one per repository, that checked the source and did not see which tool produced each answer. Paraphrases were accepted. It is not a human review.
- **Unequal guidance.** Saguri's skill tells the agent to keep return values and written fields in answers. Graphify and CodeGraph received no equivalent, so part of Saguri's accuracy lead may come from the instruction. Equalising this needs a rerun.
- **Reworded question.** The first wording of wp-taxonomy did not ask about two of its five rubric facts (a relationship row is inserted only when absent; `wp_remove_object_terms` removes old relationships), so short answers from every tool dropped them: over 15 runs each, Saguri scored 6/15 and Graphify and CodeGraph 8/15. In every Saguri session the tool had returned the source containing both facts. The question was reworded to ask for them, with the rubric unchanged, and all three tools were rerun 15 times with the same blind grader. The tables use the reworded question; the headline totals use its first five runs, like every other question. The remaining misses on it all omit `wp_remove_object_terms`.
- **Weak spots.** fastapi-request is the hardest question for the other tools (Graphify 1/5, CodeGraph 2/5), which mostly missed that `get_request_handler` returns an async app closure. On fastapi-encoder all three tools scored 4/5 and CodeGraph used the fewest tokens.
- **Scope.** Static analysis only, no editing tasks and no long conversations. The call-target labels are a diagnostic sample, not whole-repo accuracy. Dollar figures are estimates at API list prices, not quota or subscription savings.
- **Freshness.** Saguri requires an explicit `sgr index`. Graphify and CodeGraph offer watchers. Watcher-to-query latency was not measured.
- **Cluster quality.** Flow clustering was reworked for quality (specificity weighting, every-pair matching). That improved the partition's design but has no measured accuracy gain yet; labelled evaluation needs a labelled real repository.

## Reproduce

Each `--source` is a clean checkout of the input at its fixed commit. Graphify 0.9.102 must be first on `PATH`.

```sh
mkdir -p benchmarks/output/three-tool-benchmark/tools
npm install --prefix benchmarks/output/three-tool-benchmark/tools --no-audit --no-fund @colbymchenry/codegraph@1.6.2
python3 scripts/benchmark-three-tools.py --reps 3 \
  --source wordpress=<wordpress-develop>/src --source fastapi=<fastapi> --source results=<results> \
  --source frappe=<frappe> --source features=<private-plugin-c>
python3 scripts/benchmark-agent-tokens.py --reps 5 --model gpt-6-luna --effort high --arms saguri,graphify,codegraph \
  --indexes-from benchmarks/output/three-tool-benchmark
```

For the WordPress and Frappe rounds, `<corpora-root>/<tool>/<repo>` holds an indexed copy of each repository. The repositories and their `results.json` files are not committed.

```sh
python3 benchmarks/elementary/run.py <corpora-root> out.json --tools saguri,graphify,codegraph --tasks benchmarks/elementary/round5/tasks-round5.json
```

Questions and rubrics for the agent-cost pilot are in `benchmarks/token-tasks.json`. Node 24+ must be installed, and the agent runner needs a signed-in Codex CLI. Raw measurement JSON and the internal reports stay in the gitignored `.docs/` directory.
