# Demo walkthrough

Run from the saguri checkout with Node 24+ and `npm ci` completed. Commands below use the source CLI so an extra packaging step is unnecessary.

To verify the complete walkthrough before presenting, run `node scripts/demo-smoke.ts`. It checks all ten commands and both framework demos.

## WordPress: client to REST to hook to API

```sh
node packages/cli/src/bin.ts index demos/wordpress --json
node packages/cli/src/bin.ts brief invoice --repo demos/wordpress
node packages/cli/src/bin.ts show save_invoice --repo demos/wordpress
node packages/cli/src/bin.ts refs save_invoice --callers --repo demos/wordpress
node packages/cli/src/bin.ts path submitInvoice notify_accounting --repo demos/wordpress
node packages/cli/src/bin.ts trace submitInvoice --repo demos/wordpress --json
node packages/cli/src/bin.ts impact notify_accounting --repo demos/wordpress
node packages/cli/src/bin.ts hook invoice_saved --repo demos/wordpress --json
node packages/cli/src/bin.ts entity --kind meta --repo demos/wordpress --json
node packages/cli/src/bin.ts consumer export --repo demos/wordpress --json
node packages/cli/src/bin.ts consumer export --changed --repo demos/wordpress --json
node packages/cli/src/bin.ts status --repo demos/wordpress --verify --json
```

The path crosses `submitInvoice`, `invoice_endpoint`, `save_invoice`, the `invoice_saved` action, and `notify_accounting`. The graph records `invoice_status` writes, the accounting API host, script dependencies, the block, WP-CLI entry and scheduled hook. Summaries come from the comments above the functions. The second export is empty until a cluster fingerprint changes.

## Frappe: client to Python and DocType wiring

```sh
node packages/cli/src/bin.ts index demos/frappe --json
node packages/cli/src/bin.ts path syncInvoice sync_invoice --repo demos/frappe
node packages/cli/src/bin.ts trace syncInvoice --repo demos/frappe --json
node packages/cli/src/bin.ts entity --kind doctype --repo demos/frappe --json
node packages/cli/src/bin.ts hook Invoice:on_submit --repo demos/frappe --json
node packages/cli/src/bin.ts consumer export --repo demos/frappe --json
```

The graph follows the client method string to `app.api.sync_invoice`, and records Invoice document events, scheduler handlers, controller extensions and Link/Table relationships.

## Incremental path

```sh
node packages/cli/src/bin.ts index demos/wordpress --no-clusters --json
node packages/cli/src/bin.ts index demos/wordpress --clusters-only --json
```

The first command updates the graph and affected flows. It leaves clusters stale when code changes. The second computes clusters separately. A parser/grammar/extractor stamp change reparses and fully re-resolves; unchanged content reuses the local or shared cache.

## Optional agent integration

```sh
node packages/cli/src/bin.ts install /path/to/demo-repo --json
node packages/cli/src/bin.ts uninstall /path/to/demo-repo --json
```

Install adds the skill, marked instructions and prompt hook, with JSONC-aware settings edits and backups. It is optional for presenting the CLI.

## Claims to use

This is a working structural graph demonstration with source-backed framework hops and cluster exports. The local fixtures and existing unit suite pass. Large-repo accuracy labels, human cluster review, broad platform/performance gates and measured agent-cost results remain separate validation work. Do not present those as completed.
