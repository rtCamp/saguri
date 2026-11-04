import { entityId, type GraphDb } from '@saguri/core';
import { scanSecrets } from '../../../packages/indexer/src/secrets.ts';

export interface Literal { kind: string; value?: any; line?: number; properties?: Record<string, Literal>; }
export interface Call { id: number; name: string; receiver: string | null; args: Literal[]; path: string; line: number; owner: string; meta: Record<string, any>; }
export class Facts {
  readonly db: GraphDb;
  readonly framework: string;
  entities = 0; edges = 0; notes: string[] = [];
  constructor(db: GraphDb, framework: string) { this.db = db; this.framework = framework; }
  entity(kind: string, name: string, owner: string | null = null, meta: Record<string, unknown> = {}): string {
    name=scanSecrets(name).source;
    const id = entityId(this.framework, kind, name);
    this.db.db.run('INSERT INTO entities(id,framework,kind,name,defined_by,meta) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET defined_by=excluded.defined_by,meta=excluded.meta', [id, this.framework, kind, name, owner, scanSecrets(JSON.stringify(meta)).source]);
    this.entities++; return id;
  }
  edge(src: string, dst: string, kind: string, confidence = 1, meta: Record<string, unknown> = {}): void {
    this.db.db.run('INSERT INTO edges(src,dst,type,confidence,weight,meta) VALUES(?,?,?,?,1,?) ON CONFLICT(src,dst,type) DO UPDATE SET confidence=excluded.confidence,meta=excluded.meta,weight=1', [src, dst, `${this.framework}:${kind}`, confidence, scanSecrets(JSON.stringify(meta)).source]); this.edges++;
  }
  entry(id: string, kind: string): void { this.db.db.run('INSERT OR IGNORE INTO entry_points VALUES(?,?)', [id, `${this.framework}:${kind}`]); }
  lookup(name: string, path?: string): string | null {
    let rows = this.db.db.prepare("SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE (s.qname=? OR s.name=?) AND s.kind != 'file' AND (? IS NULL OR f.path=?) ORDER BY s.id LIMIT 2").all(name, name, path ?? null, path ?? null) as {id:string}[];
    if (rows.length !== 1 && path) rows = this.db.db.prepare("SELECT id FROM symbols WHERE (qname=? OR name=?) AND kind != 'file' ORDER BY id LIMIT 2").all(name,name) as {id:string}[];
    return rows.length === 1 ? rows[0]!.id : null;
  }
  callback(arg: Literal | undefined, call: Call): string | null {
    if (!arg) return null;
    if (arg.kind === 'closure') {
      const rows = this.db.db.prepare("SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.path=? AND s.line_start=? AND s.kind IN ('function','method') ORDER BY s.id LIMIT 2").all(call.path, arg.line ?? call.line) as {id:string}[];
      return rows.length === 1 ? rows[0]!.id : null;
    }
    if (typeof arg.value === 'string') return this.lookup(arg.value.replace(/^['"]|['"]$/g,''), call.path);
    if (Array.isArray(arg.value) && arg.value.length === 2) return this.lookup(`${arg.value[0]}::${arg.value[1]}`, call.path);
    return null;
  }
  calls(names: readonly string[]): Call[] {
    if (!names.length) return [];
    const rows = this.db.db.prepare(`WITH RECURSIVE owners(scope_id,cur,depth) AS (
      SELECT DISTINCT scope_id,scope_id,0 FROM refs WHERE name IN (${names.map(() => '?').join(',')}) AND scope_id IS NOT NULL
      UNION ALL SELECT o.scope_id,s.parent_id,o.depth+1 FROM owners o JOIN scopes s ON s.id=o.cur WHERE s.parent_id IS NOT NULL AND o.depth<64
    ), nearest AS (SELECT o.scope_id, sc.symbol_id, MIN(o.depth) depth FROM owners o JOIN scopes sc ON sc.id=o.cur WHERE sc.symbol_id IS NOT NULL GROUP BY o.scope_id)
    SELECT r.id,r.name,r.receiver,r.meta,f.path,r.line,n.symbol_id owner FROM refs r JOIN files f ON f.id=r.file_id JOIN nearest n ON n.scope_id=r.scope_id WHERE r.name IN (${names.map(() => '?').join(',')}) ORDER BY f.path,r.off,r.id`).all(...names, ...names) as any[];
    return rows.map((row) => { const meta = JSON.parse(row.meta); return { ...row, meta, args: meta.args ?? [] }; });
  }
  /** Files a pack reads for facts; test fixtures (a block.json under tests/) are not the product's. */
  files(pattern: string): {path:string}[] { return this.db.db.prepare("SELECT path FROM files WHERE path GLOB ? AND provenance<>'test' ORDER BY path").all(pattern) as {path:string}[]; }
}
export function literal(arg: Literal | undefined): string | null { return arg?.kind === 'string' && typeof arg.value === 'string' ? arg.value : null; }
