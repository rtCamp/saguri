import { GraphDb, SCHEMA_VERSION } from '@saguri/core';
import { buildRegistry } from '@saguri/registry/packs';

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

interface DoctorReport {
  ok: boolean;
  version: string;
  checks: DoctorCheck[];
}

/** Checks that this machine can run saguri: the runtime, SQLite, the schema and the packs. */
export function doctor(root: string, version: string): DoctorReport {
  const checks: DoctorCheck[] = [];

  checks.push({
    name: 'runtime',
    ok: Number(process.versions.node.split('.')[0]) >= 24,
    detail: `node ${process.versions.node} (24+ required)`,
  });

  let db: GraphDb | null = null;
  try {
    db = GraphDb.open({ root, local: true, path: ':memory:' });
    checks.push({ name: 'sqlite opens', ok: true });
    checks.push({
      name: 'schema migrates',
      ok: db.userVersion() === SCHEMA_VERSION,
      detail: `v${db.userVersion()} of ${SCHEMA_VERSION}`,
    });

    db.setMeta('doctor', 'ok');
    checks.push({ name: 'read/write', ok: db.getMeta('doctor') === 'ok' });

    const tables = db.db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => r.name)
      .filter((n) => !n.startsWith('sqlite_') && !n.startsWith('symbol_fts_'));
    checks.push({ name: 'tables', ok: tables.length >= 9, detail: tables.join(', ') });
  } catch (error) {
    checks.push({ name: 'sqlite', ok: false, detail: (error as Error).message });
  } finally {
    db?.close();
  }

  try {
    const registry = buildRegistry();
    checks.push({
      name: 'registry',
      ok: true,
      detail: `${registry.packs().length} packs, ${registry.edgeKinds().length} edge kinds, ${registry.extensions().length} extensions`,
    });
  } catch (error) {
    checks.push({ name: 'registry', ok: false, detail: (error as Error).message });
  }

  return { ok: checks.every((c) => c.ok), version, checks };
}
