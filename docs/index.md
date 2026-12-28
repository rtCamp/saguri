# Saguri

Saguri (`sgr`) builds an offline code graph of one repository, so you and your coding agent can ask structural questions instead of grepping. Who calls this function? How does this click in JavaScript reach that PHP hook listener? What could this change break?

It reads JavaScript, TypeScript, PHP and Python, and understands WordPress and Frappe wiring. Every answer comes from the source, configuration and the authors' own doc comments. There are no model calls and no embeddings, and nothing leaves your machine.

## See it

In the bundled WordPress demo, one command follows a call from a JavaScript `apiFetch` through the REST route, the PHP callback and a `do_action` to the hook's listener:

```sh
sgr path submitInvoice notify_accounting
```

```
  function submitInvoice invoice.js:3 id=33e5370a
  -wordpress:calls_route 0.95-> function invoice_endpoint plugin.php:15 id=eb9a1074
  -calls 0.87-> function save_invoice plugin.php:6 id=419e467d
  -wp:fires 0.87-> action invoice_saved id=e76cf8a1
  -wp:dispatches 0.79-> function notify_accounting plugin.php:11 id=b31e1b8d
```

Each hop shows how it was made and how confident Saguri is in it. Grep loses the trail at the first `apiFetch` or `do_action`; Saguri follows it. With `--format mermaid` the same answer comes back [as a diagram](commands.md#diagrams).

## Try it

You need Node 24 or newer.

```sh
npm install -g @rtcamp/saguri
sgr index /path/to/your/project
sgr brief "where are invoices saved" --repo /path/to/your/project
```

[Getting started](getting-started.md) walks through this on the demo project in about fifteen minutes.

## What it understands

| Area | Coverage |
| --- | --- |
| Languages | JavaScript, TypeScript, TSX, Vue `<script>` blocks, PHP and Python, parsed with Tree-sitter |
| WordPress | Hooks and their listeners, REST routes and `apiFetch` callers, blocks, shortcodes, WP-CLI commands, cron events, options, meta keys, script handles and more |
| Frappe | `hooks.py`, DocTypes and their links, whitelisted methods and their `frappe.call` callers, doc events, scheduled jobs |
| Configuration | npm and Composer manifests and lockfiles, GitHub workflows, PHPUnit and wp-env config |
| Coding agents | A generated skill and an optional prompt hook for Claude Code, Codex or any agent that can run a shell command |

## Where to go next

| I want to… | Read |
| --- | --- |
| Install Saguri and run the first queries | [Getting started](getting-started.md) |
| Look up a command and its options | [Commands](commands.md) |
| Set up Claude Code, Codex or another agent | [Coding agents](agents.md) |
| Trace WordPress hooks, REST routes or Frappe methods | [WordPress and Frappe](wordpress-and-frappe.md) |
| Skip bundled plugins, run in CI, fix a broken index | [Configuration](configuration.md) |
| Understand resolution, confidence, flows and limits | [How Saguri works](how-saguri-works.md) |
| See how Saguri compares with Graphify and CodeGraph | [Benchmarks](comparison.md) |
| Work on Saguri itself | [`ARCHITECTURE.md`](../ARCHITECTURE.md) and [`CONTRIBUTING.md`](../CONTRIBUTING.md) |
