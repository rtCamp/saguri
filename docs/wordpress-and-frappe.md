# WordPress and Frappe

Most of a WordPress or Frappe codebase is wired together by strings: a hook name, a REST path, a dotted method name in `hooks.py`. Grep finds the string but not what it connects. Saguri's framework packs read that wiring and turn it into graph edges, so `trace`, `path`, `impact` and flows follow it like any other call.

Both demos live in the Saguri repository under [`demos/`](../demos). Copy one outside the checkout and index it, as in [Getting started](getting-started.md#2-index-the-demo).

## WordPress

### The demo: client to REST to hook to API

The demo plugin has a JavaScript `submitInvoice()` that posts to `/demo/v1/invoice`. The route's PHP callback calls `save_invoice()`, which writes a meta key and fires `invoice_saved`; `notify_accounting()` listens to that action and calls an external API.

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

```sh
sgr hook invoice_saved
```

```
wordpress action invoice_saved
Handlers: 1 of 1
  plugin.php:11 notify_accounting id=b31e1b8d priority=10 confidence=0.9 resolution=local
    registered at plugin.php:19 by plugin.php
Fired by: 2 of 2
  plugin.php:22 plugin.php
  plugin.php:8 save_invoice
Removals: 0
```

```sh
sgr entity --kind meta
```

```
plugin.php
  7 meta invoice_status id=39a9e45c
    <- writes by save_invoice plugin.php:6
```

The graph also records the accounting API host, the script handle and its dependencies, the WP-CLI command and the scheduled event. `sgr flow --symbol submitInvoice --compact` shows the stored execution flow from the client call, step by step.

### What the WordPress pack reads

| Wiring | Becomes |
| --- | --- |
| `add_action`, `add_filter`, `remove_*` with priority and every callback form | Hook `listens` / `removes` edges |
| `do_action`, `apply_filters` and their variants, including docblocks above them | Hook `fires` edges; pattern names like `save_post_{$type}` match at reduced confidence |
| `register_rest_route` (callbacks and permission callbacks), also in a loop over a list a method returns, and the paths `apiFetch` and `fetch` request, written in place or built from constants and templates | A REST route entity, and a cross-language `calls_route` edge from the JavaScript caller to the PHP callback for the same path and HTTP method |
| `jQuery.post`, `jQuery.get` and `jQuery.ajax` with an `action` | The JavaScript caller fires the `wp_ajax_*` or `admin_post_*` hook |
| `block.json`, shortcodes, block render callbacks | Block and shortcode entities linked to their callbacks and `render` files |
| Settings sections and fields, `register_setting`, meta boxes, dashboard widgets, and activation, deactivation and uninstall hooks | Entities linked to the callbacks WordPress runs later |
| `WP_CLI::add_command`, `wp_schedule_event`, and the functions that unschedule events | CLI command and cron event entities; cron listeners become entry points |
| Options, transients, and post, user, term and comment meta, including network and user options | `reads` / `writes` edges to option, meta and transient entities |
| `$wpdb` queries, `$wpdb->prepare()` and `dbDelta()` | `reads` / `writes` edges to the tables the SQL names, without the site's prefix |
| `wp_register_script`, `wp_enqueue_*` | Script and style handles with their dependencies |
| Post types, post statuses, abilities, taxonomies, capabilities, `theme.json`, template hierarchy | Entities with their defining code |
| `wp_remote_*` and `wp_safe_remote_*` calls, header names | API host and header literals |
| Plugin and theme headers | An inventory of installed units, with name, version, author and ownership |

**Names written as constants are resolved.** A hook, option, meta, cron, route or handle name written as `self::HOOK`, `static::HOOK`, `Foo::HOOK`, a namespaced `const` or a `define()` is folded to its string value, resolving names the way PHP does. So is `$this->name` when the class declares a string default and never reassigns it, and a concatenation whose every piece folds. A REST namespace or path with pieces that can't be read is kept as a `*` pattern route that still matches `apiFetch` calls at reduced confidence.

**Names can be partly built.** An option, transient, theme mod or meta key such as `'acme_report_' . $id` is recorded as `acme_report_*`, with lower confidence than an exact name.

**WordPress core stays out of the index.** Hooks fired by core come from a bundled catalog generated from [wp-hooks](https://github.com/johnbillion/wp-hooks), and core functions and classes from a names-only catalog generated from `php-stubs/wordpress-stubs`. A plugin's call to `esc_html()` ends at a labelled platform leaf instead of being guessed. The catalog only applies to code that uses WordPress APIs and doesn't declare core itself.

### Large WordPress repositories

A site repository often bundles dozens of third-party plugins. Mark them as `third_party`, or skip indexing them entirely, with [ownership rules](configuration.md#ownership-rules), so answers focus on your code. Your hook listeners stay in the graph even when the plugin that fires the hook is skipped.

## Frappe

### The demo: client to Python and DocType wiring

The Frappe demo has a client script calling `frappe.call('app.api.sync_invoice')`, a whitelisted Python method, an `Invoice` DocType, and `hooks.py` entries for a doc event, a scheduled job and a controller extension.

```sh
sgr path syncInvoice sync_invoice
```

```
  function syncInvoice app/invoice.js:2 id=acb55f56
  -frappe:calls_method 1.00-> function sync_invoice app/api.py:4 id=8e670240
```

```sh
sgr hook Invoice:on_submit
```

```
frappe doc_event Invoice:on_submit
Handlers: 2 of 2
  app/doctype/invoice/invoice.py:3 Invoice.on_submit id=7514a18c priority=10 confidence=1 resolution=local
  app/api.py:13 on_invoice_submit id=4a515feb priority=10 confidence=1 resolution=local
Fired by: 0 of 0
Removals: 0
```

```sh
sgr entity --kind doctype
```

```
(graph)
  0 doctype Customer id=28ed8f23
  0 doctype Invoice Item id=8bd87586
app/doctype/invoice/invoice.json
  0 doctype Invoice id=92f60199
    <- implements_doctype by Invoice app/doctype/invoice/invoice.py:1
    <- writes by sync_invoice app/api.py:4
```

### What the Frappe pack reads

| Wiring | Becomes |
| --- | --- |
| `hooks.py`, read as data | Doc events (including `*`), scheduler events, `override_*` and `extend_doctype_class`. Any other key, such as `after_migrate`, `before_request` or one that only another app reads, links to the functions it names |
| DocType JSON | DocType and field entities, with Link, Table and Dynamic Link edges |
| `@frappe.whitelist` methods and `frappe.call`, `frm.call`, frappe-ui and `frappe-react-sdk` calls | A cross-language `calls_method` edge from the client to the Python function |
| Controllers by convention, client scripts, patches | Linked to their DocType |
| `publish_realtime`, `frappe.realtime.on` and `useSocketEvent` | A realtime event entity joining the sender to its listeners |
| `frappe.enqueue` and `frappe.enqueue_doc` | A `calls_method` edge to the function or controller method the job runs |
| Controllers, and saving, submitting or deleting a document | Methods like `validate` and `on_update` handle that DocType's event, next to the `hooks.py` handlers, and the function that saves the document fires it |
| `frappe.db`, `frappe.qb` and tables in raw SQL | `reads` / `writes` edges to DocTypes |
| Override chains across apps | Followed through `override_*` and `extend_doctype_class` |

**Apps outside the index stay outside.** A path into an app you haven't indexed, such as `frappe.client.get`, is left unresolved, not matched to a local function with the same last name. To follow wiring between apps, index the bench's `apps` folder.

## What neither pack can see

Some wiring lives in the database rather than the code: active plugins, post types registered through ACF or CPT UI, shortcodes inside post content, Frappe Client Scripts, Server Scripts, Custom Fields, Property Setters and Workflows. Saguri marks these edges with a condition or lists them as blind spots. Fixtures committed to the repository reduce the gap. Fully dynamic names, such as `do_action($var)` or `frappe.get_attr(name)`, stay unresolved. See [Limits and blind spots](how-saguri-works.md#limits-and-blind-spots).
