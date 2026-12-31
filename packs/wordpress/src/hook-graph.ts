import { readFileSync } from 'node:fs';
import { type GraphDb, entityId } from '@saguri/core';

export const FRAMEWORK = 'wordpress';
type Catalog = {
  version: string;
  hooks: { name: string; kind: string; summary: string; description: string; args: number }[];
};
let catalog: Catalog | undefined;
let coreHooks: Map<string, Catalog['hooks'][number]> | undefined;
function coreHook(kind: string, name: string) {
  if (!coreHooks) {
    catalog = JSON.parse(readFileSync(new URL('./core-hooks.json', import.meta.url), 'utf8')) as Catalog;
    coreHooks = new Map(catalog.hooks.map((hook) => [hook.kind + ':' + hook.name, hook]));
  }
  return coreHooks.get(kind + ':' + name);
}

type Meta = Record<string, unknown>;

/** Writes hooks, framework objects and their links, merging what repeated calls say about the same pair. */
export class HookGraph {
  entities = 0;
  edges = 0;
  readonly notes: string[] = [];
  readonly #raw: GraphDb['db'];
  readonly #insertEntity;
  readonly #insertEdge;
  readonly #seen = new Set<string>();

  constructor(db: GraphDb) {
    this.#raw = db.db;
    this.#insertEntity = db.db.prepare(
      `INSERT INTO entities (id, framework, kind, name, defined_by, meta)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET meta = excluded.meta`,
    );
    this.#insertEdge = db.db.prepare(
      `INSERT INTO edges (src, dst, type, confidence, weight, meta)
     VALUES (?, ?, ?, ?, 1.0, ?)
     ON CONFLICT(src, dst, type) DO UPDATE SET
       weight = weight + 1.0,
       confidence = MAX(confidence, excluded.confidence),
       meta = excluded.meta`,
    );
  }

  addEntity(kind: string, name: string, definedBy: string | null, meta: Meta): string {
    const id = entityId(FRAMEWORK, kind, name);
    const core = coreHook(kind, name);
    if (core)
      meta = {
        catalog_version: catalog!.version,
        summary: core.summary,
        description: core.description,
        accepted_args: core.args,
        ...meta,
      };
    if (!this.#seen.has(id)) {
      this.#seen.add(id);
      this.entities++;
    }
    this.#insertEntity.run(id, FRAMEWORK, kind, name, definedBy, JSON.stringify(meta));
    return id;
  }

  addEdge(src: string, dst: string, type: string, confidence: number, meta: Meta): void {
    const old = this.edgeMeta(src, dst, type);
    if (old)
      meta = {
        ...old,
        ...meta,
        call_sites: [...(old.call_sites ?? []), ...((meta.call_sites as unknown[]) ?? [])],
        registrations: [...(old.registrations ?? []), ...((meta.registrations as unknown[]) ?? [])],
      };
    this.#insertEdge.run(src, dst, type, confidence, JSON.stringify(meta));
    this.edges++;
  }

  edgeMeta(src: string, dst: string, type: string): any {
    const row = this.#raw
      .prepare('SELECT meta FROM edges WHERE src=? AND dst=? AND type=?')
      .get(src, dst, type) as { meta: string } | undefined;
    return row ? JSON.parse(row.meta) : null;
  }

  setEdgeMeta(src: string, dst: string, type: string, meta: unknown): void {
    this.#raw.run('UPDATE edges SET meta=? WHERE src=? AND dst=? AND type=?', [
      JSON.stringify(meta),
      src,
      dst,
      type,
    ]);
  }
}
