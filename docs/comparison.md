# Saguri vs Graphify vs CodeGraph

How Saguri compares with Graphify 0.9.82 and CodeGraph 1.6.2 on local build cost, accuracy and agent token cost. All numbers are measured, small-sample and local. Read the [limits](#limits-and-what-is-not-claimed) before quoting them.

Saguri, Graphify and CodeGraph all build a local code graph that an agent queries instead of reading files. They differ in what they extract, how they hand results to a model and how they stay fresh.

| | Saguri | Graphify | CodeGraph |
| --- | --- | --- | --- |
| Framework facts | WordPress hooks, REST routes, Frappe doctypes and events, config entities | none ([checked](#framework-and-cluster-features)) | none (hook strings appear only as variables) |
| Flows and clusters | flows and clusters built at index time | communities only | none |
| Agent interface | CLI plus generated skill | explain/path CLI | MCP server |
| Freshness | run `sgr index` | watcher | watcher |
| Model calls or embeddings | none | none (code-only mode) | none |

## Summary

- **Build time:** Saguri has the fastest median cold build on FastAPI, Results and Frappe. CodeGraph is faster on WordPress and Features. Graphify is slower than Saguri on all five inputs.
- **Incremental update:** Saguri is fastest or tied on every no-op and most edits. Graphify is 2–11× slower. CodeGraph is faster than Saguri only on the WordPress one-file edit.
- **Call-target accuracy:** Saguri 46 of 55 correct with 0 wrong, against Graphify 21 and CodeGraph 42.
- **Agent token cost:** in a concurrent run of all three tools, Saguri used 1.41M tokens against Graphify's 2.50M and CodeGraph's 3.40M, with 28/30 fully correct answers against 23 and 27. It has the lowest median tokens on all six questions. Its one accuracy gap is fastapi-encoder, 4/5 against 5/5 for the others. See [Agent cost](#agent-cost).
- **Memory:** Saguri beats Graphify on four of five inputs. On the tiny Results repo Saguri peaks at 110 MiB against Graphify's 69 MiB.

## Build and update speed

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

A small check on the two bundled demos (`demos/wordpress`, `demos/frappe`), run with Graphify 0.9.82 (`graphify update`, code-only) and CodeGraph 1.6.2 (`init`) on the same files. The demos are tiny, so this shows which feature exists, not how well it scales. Each tool also ran through its own query commands (`path`, `explain`, `query`, `node`, `explore`).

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

## Accuracy

55 fixed real-source call sites, including 7 where the correct answer is to abstain. A site fails if it misses the target or adds a wrong one.

| Outcome | Saguri | Graphify | CodeGraph |
| --- | ---: | ---: | ---: |
| correct | **46** | 21 | 42 |
| abstained | 7 | 7 | 6 |
| missed | 2 | 20 | 3 |
| wrong | **0** | 7 | 3 |
| overreached | 0 | 0 | 1 |

On a separate 23-site ambiguity and builtin trap corpus, Saguri gets 23/23, Graphify 13/23 and CodeGraph 14/23. Saguri's two misses on the 55 sites are inherited PHP trait methods.

## Agent cost

All three tools ran together on the current Saguri build: six source-grounded questions (two WordPress, two FastAPI, two TypeScript Results) on Luna 6 (`gpt-6-luna`) at high reasoning effort, five repetitions each, 30 sessions per tool and 90 in total. Each question has a five-fact rubric, and an answer counts as fully correct only if it covers all five facts without a false claim. Totals are provider-reported across every model and tool cycle, including fallback source reads. Cached input is a subset of input and is not added again. Cost is an estimate at Standard API rates ($0.10/M input, $0.01/M cached input, $0.50/M output).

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

## Limits and what is not claimed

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

Questions and rubrics are in `benchmarks/token-tasks.json`. The indexes come from `--indexes-from <three-tool-benchmark dir>`. Graphify 0.9.82 and Node 24+ must be installed, and the agent runner needs a signed-in Codex CLI. Raw measurement JSON and the internal reports stay in the gitignored `.docs/` directory.
