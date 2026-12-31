import { afterEach, describe, test } from 'node:test';
import { expect } from '../../../scripts/test-assert.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { GraphDb } from '@saguri/core';
import { index } from '@saguri/indexer';
import { buildRegistry } from '@saguri/registry/packs';
import { resolve } from '@saguri/resolve';
import { boundaryCalls, callers, lookupCandidates, resolveHook } from '@saguri/query';
import { buildCommands } from '@saguri/tools';

import { runFrappePass } from './hooks.ts';
import { runFrappeFacts } from './facts.ts';
import { runModuleAliasPass } from '../../python/src/modules.ts';
import { runVueComponentPass } from '../../js-ts/src/vue.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sgr-frappe-reach-'));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const db = GraphDb.open({ path: ':memory:', root });
  const registry = buildRegistry();
  // As the engine does: declared roles say which pack edges count as calls.
  for (const kind of registry.edgeKinds()) {
    if (kind.control) db.db.run('INSERT OR REPLACE INTO control_kinds VALUES(?,?)', [kind.id, kind.weight]);
    if (kind.role) db.db.run('INSERT OR REPLACE INTO edge_roles VALUES(?,?)', [kind.id, kind.role]);
  }
  await index({ root, db, registry });
  resolve({ db });
  runModuleAliasPass(db);
  runVueComponentPass(db);
  await runFrappePass(db, root);
  runFrappeFacts(db, root);
  return db;
}

const APP = {
  'acme/hooks.py': `
doc_events = {"*": {"on_trash": "acme.cleanup.on_trash"}, "Todo": {"on_update": "acme.cleanup.touched"}, ("Has Role", "Todo"): {"validate": "acme.cleanup.touched"}}
scheduler_events = {"cron": {"*/5 * * * *": ["acme.jobs.expire"]}}
override_doctype_class = {"Assignment Rule": "acme.overrides.AcmeAssignmentRule"}
`,
  'acme/cleanup.py': `
def on_trash(doc, method=None):
    pass

def touched(doc, method=None):
    pass
`,
  'acme/jobs.py': `
import frappe

def expire():
    frappe.enqueue("acme.jobs.reindex", queue="long")
    frappe.enqueue(rebuild, queue="long")

def reindex():
    pass

def rebuild():
    pass
`,
  'acme/overrides.py': `
class AcmeAssignmentRule:
    pass
`,
  'acme/api.py': `
import frappe

@frappe.whitelist()
def publish_draft(name):
    pass
`,
  'frontend/src/useDraft.ts': `
import { call, useCall } from 'frappe-ui'
const PUBLISH = 'acme.api.publish_draft'
export function useDraft() {
  function publish(name: string) { return call(PUBLISH, { name }) }
  const count = useCall({ url: '/api/v2/method/acme.jobs.reindex' })
  return { publish, count }
}
`,
  'frontend/src/components/PublishButton.vue': `<template>
  <Button @click="publish">Publish</Button>
</template>

<script setup lang="ts">
import { call } from 'frappe-ui'
async function publish() {
  await confirmFirst(() => call('acme.api.publish_draft', { name: 'x' }))
}
</script>

<style scoped>
.x { color: red; }
</style>
`,
};

describe('Frappe reach through dotted paths, hooks.py keys and the frontend', () => {
  test('a dotted module path names a Python function', async () => {
    const db = await build(APP);
    expect(lookupCandidates(db, 'acme.jobs.reindex').map((c) => c.qname)).toEqual(['reindex']);
    expect(lookupCandidates(db, 'acme.overrides.AcmeAssignmentRule').map((c) => c.qname)).toEqual([
      'AcmeAssignmentRule',
    ]);
  });

  test('hook finds doc events by event or DocType, cron jobs by cron, and class overrides', async () => {
    const db = await build(APP);
    const names = (name: string) =>
      resolveHook(db, name)
        .map((h) => `${h.kind} ${h.name}`)
        .sort();
    expect(names('on_trash')).toEqual(['doc_event *:on_trash']);
    expect(names('cron')).toEqual(['scheduled_job cron:*/5 * * * *']);
    expect(resolveHook(db, 'override_doctype_class')[0]!.handlers.map((h) => h.qname)).toEqual([
      'AcmeAssignmentRule',
    ]);
  });

  test('frappe.enqueue reaches the job function, by string or by reference', async () => {
    const db = await build(APP);
    const expire = lookupCandidates(db, 'acme.jobs.expire')[0]!.id;
    const reached = db.db
      .prepare(
        `SELECT d.qname FROM edges e JOIN symbols d ON d.id = e.dst WHERE e.src = ? AND e.type = 'frappe:calls_method' ORDER BY 1`,
      )
      .all(expire) as { qname: string }[];
    expect(reached.map((r) => r.qname)).toEqual(['rebuild', 'reindex']);
  });

  test('frontend call( CONST ) and useCall( { url } ) reach whitelisted methods, visible to callers and brief', async () => {
    const db = await build(APP);
    const publish = lookupCandidates(db, 'acme.api.publish_draft')[0]!.id;
    expect(
      callers(db, publish)
        .items.map((c) => c.qname)
        .sort(),
    ).toEqual(['frontend/src/components/PublishButton.vue:{closure#0}', 'publish']);
    const composable = lookupCandidates(db, 'useDraft')[0]!.id;
    expect(
      boundaryCalls(db, composable)
        .map((r) => r.qname)
        .sort(),
    ).toEqual(['publish_draft', 'reindex']);
  });

  test('a doc event answers to "DocType event", and a tuple key registers for each DocType', async () => {
    const db = await build(APP);
    expect(resolveHook(db, 'Todo on_update').map((h) => h.name)).toEqual(['Todo:on_update']);
    expect(resolveHook(db, 'Has Role:validate')[0]!.handlers.map((h) => h.qname)).toEqual(['touched']);
    expect(resolveHook(db, 'Todo:validate')[0]!.handlers.map((h) => h.qname)).toEqual(['touched']);
  });

  test('a Vue component is a symbol by its name, and its script reaches the server', async () => {
    const db = await build(APP);
    const component = lookupCandidates(db, 'PublishButton');
    expect(component.map((c) => c.qname)).toEqual(['frontend/src/components/PublishButton.vue']);
    const publish = lookupCandidates(db, 'acme.api.publish_draft')[0]!.id;
    expect(
      callers(db, publish)
        .items.map((c) => c.path)
        .sort(),
    ).toEqual(['frontend/src/components/PublishButton.vue', 'frontend/src/useDraft.ts']);
    // Lines point into the .vue file itself.
    const site = db.db
      .prepare(
        "SELECT s.line_start line FROM symbols s WHERE s.name = 'publish' AND s.qname NOT LIKE '%useDraft%' AND s.kind = 'function'",
      )
      .get() as { line: number };
    expect(site.line).toBe(7);
    // The component's callees include what its inner functions and closures call.
    const refs = buildCommands(buildRegistry()).find((tool) => tool.name === 'refs')!;
    const callees = refs.run(db, { symbol: 'PublishButton', callees: true }) as {
      items: { qname: string }[];
    };
    expect(callees.items.map((c) => c.qname)).toContain('publish_draft');
  });
});

const FLEET = {
  'fleet/hooks.py': `
app_name = "fleet"
required_apps = ["garage"]
after_migrate = ["fleet.setup.sync_roles", "fleet.setup.sync_fields"]
before_request = "fleet.setup.check_request"
trip_summary_formatter = {"Trip": "fleet.setup.describe_trip"}
other_app_setting = {"handler": "elsewhere.api.get"}
override_whitelisted_methods = {"garage.api.get": "fleet.api.get"}
doc_events = {"Trip": {"on_update": "fleet.setup.trip_changed"}}
`,
  'api.py': `
def get():
    pass
`,
  'fleet/setup.py': `
import frappe

def sync_roles():
    pass

def sync_fields():
    pass

def check_request():
    pass

def describe_trip(trip):
    pass

def garage():
    pass

def undefined():
    pass

def trip_changed(doc, method=None):
    pass
`,
  'fleet/api.py': `
import frappe

@frappe.whitelist()
def get(name):
    pass

@frappe.whitelist()
def close_trip(name):
    pass

@frappe.whitelist()
def reopen_trip(name):
    pass
`,
  'web/names.ts': `export const API = 'fleet.api'\n`,
  'web/trips.tsx': `
import { useFrappeGetCall, useFrappePostCall } from 'frappe-react-sdk'
import { API } from './names'
export function useTrip(name: string) { return useFrappeGetCall(\`\${API}.get\`, { name }) }
export function useToggle(open: boolean) {
  return useFrappePostCall(open
    ? 'fleet.api.close_trip'
    : 'fleet.api.reopen_trip')
}
export function useDone() { useSocketEvent('trip_done', (data) => data) }
export function useAnyEvent(name: string) { useSocketEvent(\`trip_\${name}\`, (data) => data) }
export function useReplaced() { return useFrappeGetCall('garage.api.get') }
export function useProps({ API }: { API: string }) { return useFrappeGetCall(\`\${API}.get\`) }
export const useArrow = API => useFrappeGetCall(\`\${API}.get\`)
export function useParameter(API: string) { return useFrappeGetCall(\`\${API}.get\`) }
export function useForeign() { return useFrappeGetCall('frappe.client.helper') }
export function useUnknown(method: string) { return useFrappeGetCall(\`fleet.api.\${method}\`) }
`,
  'fleet/public/js/trip.js': `
const CLOSE = 'fleet.api.close_trip';
export function watch() { frappe.realtime.on('trip_done', showDone); }
function showDone() {}
export function closeTrip(frm) { return frm.call({ method: CLOSE }); }
`,
  'fleet/ops/doctype/trip/trip.json': JSON.stringify({
    doctype: 'DocType',
    name: 'Trip',
    module: 'Ops',
    fields: [],
  }),
  'fleet/ops/doctype/trip/trip.py': `
from fleet.base import Tracked

class Trip(Tracked):
    def on_update(self):
        pass

    def recount(self):
        pass
`,
  'fleet/base.py': `
class Tracked:
    def validate(self):
        pass

    def on_update(self):
        pass
`,
  'fleet/names.py': `
CLOSE_JOB = "fleet.jobs.close"
`,
  'fleet/jobs.py': `
import frappe
from . import setup
from .names import CLOSE_JOB
from fleet.setup import sync_roles

def close():
    pass

class Runner:
    def sync_roles(self):
        pass

    def start(self):
        frappe.enqueue(self.work)

    def work(self):
        pass

def schedule(name):
    frappe.enqueue(CLOSE_JOB)
    frappe.enqueue(sync_roles)
    frappe.enqueue(setup.sync_fields)
    frappe.enqueue(
        method='''fleet.setup.check_request''',
        queue="long",
    )
    frappe.enqueue_doc("Trip", name, "recount")
    frappe.enqueue(name)

def unrelated():
    job = "fleet.jobs.close"
    return job

def passed_on(job, garage, close, CLOSE_JOB=None):
    frappe.enqueue(job)
    frappe.enqueue(close)
    frappe.enqueue(CLOSE_JOB)
    frappe.enqueue(garage)
    frappe.enqueue()

def finish(name):
    frappe.publish_realtime(event="trip_done", message={})

def close_routes(name):
    frappe.db.sql("""
        UPDATE \`tabRoute\` r JOIN \`tabStop\` s ON s.parent = r.name SET r.open = 0
    """)
    frappe.db.sql(f"DELETE FROM \`tabTrip Log\` WHERE trip = {name}")
    return frappe.db.sql("SELECT name FROM \`tabRoute\`")

def reset_routes(name):
    frappe.db.sql(query="/* all stops */ UPDATE \`tabStop\` SET open = 0")
    frappe.db.sql(rf"DELETE FROM \`tabRoute\` WHERE name = {name}")
    frappe.db.sql("""
        -- the log is rebuilt later
        TRUNCATE \`tabTrip Log\`
    """)

def store(name):
    trip = frappe.new_doc("Trip")
    trip.insert()
`,
};

test('an app at the root of the repository keeps to its own paths', async () => {
  const db = await build({
    'hooks.py': 'app_name = "acme"\nown_hook = "acme.api.run"\nother_hook = "elsewhere.api.get"\n',
    'api.py': 'def run():\n    pass\n\ndef get():\n    pass\n',
  });
  expect(resolveHook(db, 'own_hook')[0]!.handlers.map((h) => h.qname)).toEqual(['run']);
  expect(resolveHook(db, 'other_hook')).toEqual([]);
});

describe('Frappe wiring that is not written in place', () => {
  const handlers = (db: GraphDb, name: string) =>
    resolveHook(db, name)
      .flatMap((h) => h.handlers.map((x) => x.qname))
      .sort();

  test('hooks written as lists, as strings, or for another app to read', async () => {
    const db = await build(FLEET);
    expect(handlers(db, 'after_migrate')).toEqual(['sync_fields', 'sync_roles']);
    expect(handlers(db, 'before_request')).toEqual(['check_request']);
    expect(handlers(db, 'trip_summary_formatter')).toEqual(['describe_trip']);
    // A path into another app is not whichever local function shares its last name.
    expect(resolveHook(db, 'other_app_setting')).toEqual([]);
    // An app name is not a handler, even when a function has that name.
    expect(handlers(db, 'required_apps')).toEqual([]);
  });

  test('saving a document reaches its controller, inherited methods included', async () => {
    const db = await build(FLEET);
    expect(handlers(db, 'Trip:on_update')).toEqual(['Trip.on_update', 'trip_changed']);
    expect(handlers(db, 'Trip:validate')).toEqual(['Tracked.validate']);
    expect(resolveHook(db, 'Trip:validate')[0]!.firedBy.map((site) => site.qname)).toEqual(['store']);
  });

  test('frontend calls reach Python through templates, constants, conditions and overrides', async () => {
    const db = await build(FLEET);
    const calls = (
      db.db
        .prepare(
          "SELECT s.name || ' > ' || d.name AS link FROM edges e JOIN symbols d ON d.id = e.dst JOIN symbols s ON s.id = e.src WHERE s.lang <> 'python' AND e.type = 'frappe:calls_method' ORDER BY 1",
        )
        .all() as { link: string }[]
    ).map((r) => r.link);
    expect(calls).toEqual([
      'closeTrip > close_trip',
      'useReplaced > get',
      'useToggle > close_trip',
      'useToggle > reopen_trip',
      'useTrip > get',
    ]);
  });

  test('a realtime event joins its sender to its listeners', async () => {
    const db = await build(FLEET);
    expect(db.db.prepare("SELECT name FROM entities WHERE kind = 'realtime_event'").all()).toEqual([
      { name: 'trip_done' },
    ]);
    const event = resolveHook(db, 'trip_done')[0]!;
    expect(event.firedBy.map((site) => site.qname)).toEqual(['finish']);
    expect(event.handlers.map((handler) => handler.qname).sort()).toEqual(['showDone', 'useDone']);
  });

  test('raw SQL writes the table it changes and reads the others', async () => {
    const db = await build(FLEET);
    const tables = (from: string) =>
      (
        db.db
          .prepare(
            "SELECT substr(e.type, 8) || ' ' || en.name AS use FROM edges e JOIN entities en ON en.id = e.dst JOIN symbols s ON s.id = e.src WHERE s.qname = ? ORDER BY 1",
          )
          .all(from) as { use: string }[]
      ).map((r) => r.use);
    expect(tables('close_routes')).toEqual(['reads Route', 'reads Stop', 'writes Route', 'writes Trip Log']);
    expect(tables('reset_routes')).toEqual(['writes Route', 'writes Stop', 'writes Trip Log']);
  });

  test('jobs are found by constant, import, module, keyword and method', async () => {
    const db = await build(FLEET);
    const jobs = (from: string) =>
      (
        db.db
          .prepare(
            "SELECT f.path || ' ' || d.qname AS job FROM edges e JOIN symbols d ON d.id = e.dst JOIN files f ON f.id = d.file_id JOIN symbols s ON s.id = e.src WHERE s.qname = ? AND e.type = 'frappe:calls_method' ORDER BY 1",
          )
          .all(from) as { job: string }[]
      ).map((r) => r.job);
    expect(jobs('schedule')).toEqual([
      'fleet/jobs.py close',
      'fleet/ops/doctype/trip/trip.py Trip.recount',
      'fleet/setup.py check_request',
      'fleet/setup.py sync_fields',
      'fleet/setup.py sync_roles',
    ]);
    expect(jobs('Runner.start')).toEqual(['fleet/jobs.py Runner.work']);
    // A parameter is not the local variable or the function that shares its name.
    expect(jobs('passed_on')).toEqual([]);
  });

  test('an override names the original and never points a method at itself', async () => {
    const db = await build(FLEET);
    const target = db.db
      .prepare(
        "SELECT f.path FROM entities en JOIN edges e ON e.src = en.id JOIN symbols s ON s.id = e.dst JOIN files f ON f.id = s.file_id WHERE en.kind = 'method_override' AND en.name = 'garage.api.get'",
      )
      .all() as { path: string }[];
    expect(target.map((r) => r.path)).toEqual(['fleet/api.py']);
    expect(db.db.prepare("SELECT count(*) c FROM edges WHERE type = 'frappe:overrides'").get()).toEqual({
      c: 0,
    });
  });
});
