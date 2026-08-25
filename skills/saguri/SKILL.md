---
name: saguri
description: Answer questions about a PHP / JavaScript / TypeScript / Python repository from a local code graph instead of grepping — who calls this, what breaks if I change it, which handlers run on this WordPress hook or Frappe doc_event, where is this post type or DocType registered, what is the shortest path from A to B. Use before a broad grep or read sweep in an unfamiliar or large codebase, and whenever a question is about call relationships rather than text.
---

# saguri

A local code knowledge graph, queried through the `sgr` binary. Every answer
carries a file, a line, and a confidence, so a resolved call site does not need
a file read to confirm it.

## Start here

```sh
sgr status                                    # is there an index, and is it fresh?
sgr index                                     # build or update it (incremental)
sgr context_pack change how revisions are saved   # one call, most tasks
```

`context_pack` takes a task in plain words and returns the seed symbols with
signatures and inlined source, one hop of callers and callees, and any framework
hooks or entities the task names. Reach for it first; the primitives below are
for following up on what it returns.

If `sgr` is not installed:

```sh
curl -fsSL https://raw.githubusercontent.com/rtCamp/saguri/main/scripts/install.sh | sh
```

## Which command answers which question

| Question | Command |
|---|---|
| Where do I start on this task? | `sgr context_pack <task in words>` |
| Who calls this? | `sgr callers <symbol>` |
| What does this call? | `sgr callees <symbol>` |
| What breaks if I change this? | `sgr impact_of <symbol>` |
| What runs on this hook, in what order? | `sgr resolve_hook <hook>` |
| Where is this post type / DocType / REST route / shortcode registered? | `sgr find_entity --name <name>` |
| What is this symbol, exactly? | `sgr get_symbol <symbol>` |
| How does A reach B? | `sgr path_between <from> <to>` |
| Does a name like this exist? | `sgr search <text>` |

`sgr tools` lists all of them; `sgr <tool> --help` gives every argument. Both are
generated from the tool definitions, so they cannot drift from what the binary
actually accepts.

Every command answers JSON. `--json` puts it on one line. `--repo <path>` reads
another repository's index; the default is the working directory.

## Reading the answers

- **`confidence`** is on every edge. `callers` and `callees` exclude anything
  below 0.5 by default, which drops ambiguous matches. Lower it with
  `--min-confidence` only when an answer looks missing, and then treat what
  arrives as candidates.
- **Ambiguous references are a candidate list, not an answer.** `sgr status`
  splits references into confident, ambiguous and unresolved. Do not state an
  ambiguous edge as fact.
- **`provenance`** says whose code an answer is: `first_party` (this
  repository), `platform` (the framework it runs on), `third_party` (vendored),
  `generated`. Pass `--provenance first_party` while working on the project;
  leave it off when debugging into the framework. In a checkout *of* a framework
  — WordPress core itself — the framework's own code is `platform`, so filtering
  to `first_party` there returns nothing.
- **`stale: true`** from `sgr status` means the graph was indexed after it was
  last resolved. Re-run `sgr index` before trusting edges.
- **Unresolved is not failure.** Most unresolved references are language
  builtins and runtime globals; `sgr status` breaks them down. `undeclared`
  is the interesting bucket — a name nothing in the repository declares.

## Cost discipline

Results are already token-shaped: `--limit` bounds them, `context_pack
--budget <chars>` bounds the pack, and every item carries `path` and `line`. Use
those coordinates directly rather than reading the file to find what the answer
already told you. A truncated result says `truncated: true` — ask for more with
`--limit` rather than assuming you saw everything.

## When not to use this

The graph knows declarations and call relationships. It does not know string
contents, config values, or anything about a file it does not parse — for those,
grep is still the right tool.
