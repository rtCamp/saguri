import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';

import { runFrappePass } from './hooks.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-frappe-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const db = GraphDb.open({ path: ':memory:', root });
  await index({ root, db, registry: buildRegistry() });
  resolve({ db });
  const pass = await runFrappePass(db, root);
  return { db, pass, root };
}

const entity = (db: GraphDb, kind: string, name: string) =>
  db.db
    .query<{ id: string; meta: string; defined_by: string | null }, [string, string]>(
      `SELECT id, meta, defined_by FROM entities WHERE kind = ? AND name = ?`,
    )
    .get(kind, name);

const handlers = (db: GraphDb, kind: string, name: string) =>
  db.db
    .query<{ qname: string; confidence: number }, [string, string]>(
      `SELECT s.qname, e.confidence FROM entities en
         JOIN edges e   ON e.src = en.id AND e.type = 'frappe:dispatches'
         JOIN symbols s ON s.id = e.dst
        WHERE en.kind = ? AND en.name = ? ORDER BY s.qname`,
    )
    .all(kind, name);

const APP = {
  'app/hooks.py': `
app_name = "app"

doc_events = {
    "Sales Invoice": {
        "on_submit": "app.tasks.post_invoice",
        "validate": ["app.tasks.check_invoice", "app.tasks.audit"],
    },
    "*": {
        "on_update": "app.tasks.audit",
    },
}

scheduler_events = {
    "daily": ["app.tasks.nightly"],
    "cron": {"0/5 * * * *": ["app.tasks.frequent"]},
}

override_whitelisted_methods = {
    "app.tasks.audit": "app.tasks.nightly",
}
`,
  'app/tasks.py': `
import frappe

def post_invoice(doc, method=None):
    pass

def check_invoice(doc, method=None):
    pass

def audit(doc, method=None):
    pass

def nightly():
    pass

def frequent():
    pass

@frappe.whitelist()
def public_endpoint():
    return 1
`,
  'app/selling/doctype/sales_invoice/sales_invoice.json': JSON.stringify({
    doctype: 'DocType',
    name: 'Sales Invoice',
    module: 'Selling',
    is_submittable: 1,
    fields: [
      { fieldname: 'customer', fieldtype: 'Link', options: 'Customer' },
      { fieldname: 'total', fieldtype: 'Currency' },
    ],
  }),
  'app/selling/doctype/sales_invoice/sales_invoice.py': `
from frappe.model.document import Document

class SalesInvoice(Document):
    def validate(self):
        pass
`,
};

describe('doc_events', () => {
  test('a lifecycle event resolves to its handler function', async () => {
    // hooks.py is a nested Python dict, which a positional-argument
    // configuration structurally cannot express.
    const { db } = await build(APP);
    expect(handlers(db, 'doc_event', 'Sales Invoice:on_submit')).toEqual([
      { qname: 'post_invoice', confidence: 1 },
    ]);
  });

  test('a list of handlers resolves to all of them, beside the controller method', async () => {
    const { db } = await build(APP);
    expect(handlers(db, 'doc_event', 'Sales Invoice:validate').map((h) => h.qname)).toEqual([
      'SalesInvoice.validate',
      'audit',
      'check_invoice',
    ]);
  });

  test('a dotted path resolves by module, not by bare name', async () => {
    const { db } = await build(APP);
    // `app.tasks.post_invoice` means tasks.py specifically. Confidence 1.0
    // records that the module matched, not just the name.
    expect(handlers(db, 'doc_event', 'Sales Invoice:on_submit')[0]!.confidence).toBe(1);
  });

  test('a wildcard doc_event is flagged, not flattened onto one DocType', async () => {
    const { db } = await build(APP);
    const wildcard = entity(db, 'doc_event', '*:on_update');
    expect(wildcard).toBeTruthy();
    // `*` applies to every DocType — a far larger blast radius, worth marking.
    expect(JSON.parse(wildcard!.meta).wildcard).toBe(true);
  });

  test('a DocType fires its own lifecycle events', async () => {
    const { db } = await build(APP);
    const fired = db.db
      .query<{ name: string }, []>(
        `SELECT dst.name FROM edges e
           JOIN entities src ON src.id = e.src
           JOIN entities dst ON dst.id = e.dst
          WHERE e.type = 'frappe:fires' AND src.name = 'Sales Invoice'`,
      )
      .all()
      .map((r) => r.name);
    expect(fired).toContain('Sales Invoice:on_submit');
  });
});

describe('doctypes', () => {
  test('a schema becomes an entity carrying its module and fields', async () => {
    const { db } = await build(APP);
    const dt = entity(db, 'doctype', 'Sales Invoice');
    const meta = JSON.parse(dt!.meta);
    expect(meta.module).toBe('Selling');
    expect(meta.submittable).toBe(true);
    expect(meta.fields).toEqual(['customer', 'total']);
  });

  test('the controller class is linked by directory convention', async () => {
    const { db } = await build(APP);
    const dt = entity(db, 'doctype', 'Sales Invoice');
    expect(dt!.defined_by).toBeTruthy();
    const controller = db.db
      .query<{ qname: string }, [string]>(`SELECT qname FROM symbols WHERE id = ?`)
      .get(dt!.defined_by!);
    expect(controller?.qname).toBe('SalesInvoice');
  });

  test('a Link field becomes an edge to the DocType it points at', async () => {
    const { db } = await build(APP);
    const links = db.db
      .query<{ field: string }, []>(
        `SELECT json_extract(e.meta,'$.field') AS field FROM edges e
           JOIN entities src ON src.id = e.src
          WHERE e.type = 'frappe:links' AND src.name = 'Sales Invoice'`,
      )
      .all();
    expect(links.map((l) => l.field)).toEqual(['customer']);
  });
});

describe('scheduler and endpoints', () => {
  test('a named frequency resolves its handlers', async () => {
    const { db } = await build(APP);
    expect(handlers(db, 'scheduled_job', 'daily').map((h) => h.qname)).toEqual(['nightly']);
  });

  test('a cron expression becomes its own job', async () => {
    const { db } = await build(APP);
    expect(handlers(db, 'scheduled_job', 'cron:0/5 * * * *').map((h) => h.qname)).toEqual(['frequent']);
  });

  test('@frappe.whitelist marks a function as an endpoint', async () => {
    const { db } = await build(APP);
    expect(entity(db, 'whitelisted_method', 'public_endpoint')).toBeTruthy();
  });

  test('override_whitelisted_methods becomes an override edge', async () => {
    const { db } = await build(APP);
    const overrides = db.db
      .query<{ c: number }, []>(`SELECT count(*) c FROM edges WHERE type = 'frappe:overrides'`)
      .get();
    expect(overrides!.c).toBeGreaterThan(0);
  });
});

describe('honesty', () => {
  test('an unresolvable handler is reported, not silently dropped', async () => {
    const { pass } = await build({
      'app/hooks.py': `doc_events = {"Thing": {"validate": "app.missing.nowhere"}}`,
      'app/tasks.py': `def unrelated(): pass`,
    });
    expect(pass.notes.some((n) => n.includes('nowhere'))).toBe(true);
  });

  test('a malformed DocType schema is reported, not fatal', async () => {
    const { pass } = await build({
      'app/x/doctype/broken/broken.json': '{ not json',
      'app/hooks.py': 'app_name = "app"',
    });
    expect(pass.notes.some((n) => n.includes('broken.json'))).toBe(true);
  });
});

test('cross-app class chains use declared app order and expose missing order', async () => {
  const files = {
    'base/doctype/invoice/invoice.json': JSON.stringify({ doctype: 'DocType', name: 'Invoice', fields: [] }),
    'base/doctype/invoice/invoice.py': 'class Invoice:\n    pass\n',
    'app1/hooks.py':
      "override_doctype_class = {'Invoice': 'app1.controllers.CustomInvoice'}\nextend_doctype_class = {'Invoice': ['app1.controllers.FirstMixin']}\n",
    'app1/controllers.py': 'class CustomInvoice:\n    pass\nclass FirstMixin:\n    pass\n',
    'app2/hooks.py': "extend_doctype_class = {'Invoice': ['app2.controllers.SecondMixin']}\n",
    'app2/controllers.py': 'class SecondMixin:\n    pass\n',
  };
  const unordered = await build(files);
  try {
    const chain = entity(unordered.db, 'class_chain', 'Invoice')!;
    expect(JSON.parse(chain.meta).effective_chain).toBe(null);
    expect(unordered.pass.notes.some((note) => note.includes('installed-app order unknown'))).toBe(true);
  } finally {
    unordered.db.close();
  }
  const ordered = await build({
    ...files,
    'site_config.json': JSON.stringify({ installed_apps: ['base', 'app1', 'app2'] }),
  });
  try {
    const meta = JSON.parse(entity(ordered.db, 'class_chain', 'Invoice')!.meta);
    expect(meta.order_known).toBe(true);
    expect(meta.unresolved).toBe(false);
    expect(meta.effective_chain.map((item: { name: string }) => item.name)).toEqual([
      'app2.controllers.SecondMixin',
      'app1.controllers.FirstMixin',
      'app1.controllers.CustomInvoice',
    ]);
  } finally {
    ordered.db.close();
  }
});
