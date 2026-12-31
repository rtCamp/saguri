import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { runFrappeFacts } from './facts.ts';

test('query builder and db calls use literal DocTypes and abstain on dynamic names', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-qb-'));
  const db = GraphDb.open({ path: ':memory:', root });
  try {
    writeFileSync(
      join(root, 'api.py'),
      `import frappe

def query(name):
    Invoice = frappe.qb.DocType('Invoice')
    frappe.qb.from_(Invoice)
    frappe.qb.into(frappe.qb.DocType('Audit'))
    frappe.qb.from_(frappe.qb.DocType('Customer'))
    frappe.db.get_value('Account', 'id')
    frappe.db.set_value('Payment', 'id', 'status', 'paid')
    frappe.get_cached_doc('Cached', 'id')
    frappe.db.count('Counted')
    last = frappe.get_last_doc('Last')
    last.save()
    frappe.get_doc({'doctype': 'Chained', 'title': name}).insert()
    made = frappe.get_doc({**name, 'doctype': 'Made'})
    made.insert()
    made = frappe.get_doc(name)
    made.submit()
    unsaved = frappe.get_doc({'doctype': 'Unsaved'})
    frappe.qb.from_(name)
    frappe.other.get_value('Wrong', 'id')
`,
    );
    await index({ root, db, registry: buildRegistry() });
    const report = runFrappeFacts(db, root);
    const effects = db.db
      .prepare('SELECT en.name,e.type FROM edges e JOIN entities en ON en.id=e.dst ORDER BY en.name,e.type')
      .all();
    assert.deepEqual(effects, [
      { name: 'Account', type: 'frappe:reads' },
      { name: 'Audit', type: 'frappe:writes' },
      { name: 'Cached', type: 'frappe:reads' },
      { name: 'Chained', type: 'frappe:writes' },
      { name: 'Counted', type: 'frappe:reads' },
      { name: 'Customer', type: 'frappe:reads' },
      { name: 'Invoice', type: 'frappe:reads' },
      { name: 'Last', type: 'frappe:reads' },
      { name: 'Last', type: 'frappe:writes' },
      { name: 'Made', type: 'frappe:writes' },
      { name: 'Payment', type: 'frappe:writes' },
    ]);
    assert.ok(report.notes.some((note) => note.includes('unresolved')));
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a DocType keeps its schema when another DocType links to it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'saguri-schema-'));
  const db = GraphDb.open({ path: ':memory:', root });
  const schema = (name: string, fields: object[]) => {
    const folder = join(root, 'fleet/ops/doctype', name.toLowerCase());
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, `${name.toLowerCase()}.json`),
      JSON.stringify({ doctype: 'DocType', name, module: 'Ops', fields }),
    );
  };
  try {
    // Trip is read first, then Vehicle links to it.
    schema('Trip', []);
    schema('Vehicle', [{ fieldname: 'trip', fieldtype: 'Link', options: 'Trip' }]);
    await index({ root, db, registry: buildRegistry() });
    runFrappeFacts(db, root);
    const trip = db.db
      .prepare(
        "SELECT json_extract(meta,'$.module') module, json_extract(meta,'$.path') path FROM entities WHERE kind='doctype' AND name='Trip'",
      )
      .get();
    assert.deepEqual({ ...(trip as object) }, { module: 'Ops', path: 'fleet/ops/doctype/trip/trip.json' });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
