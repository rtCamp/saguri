import { existsSync, readFileSync, writeFileSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { GraphDb } from './db.ts';
import { Database } from './sqlite.ts';

/** Move legacy receipts out of the graph without dropping acknowledgements. */
export function migrateExportReceipts(db: GraphDb): void {
  if (db.info.path === ':memory:') return;
  const legacy=db.db.prepare('SELECT cluster_id,fingerprint FROM export_fingerprints').all() as {cluster_id:string;fingerprint:string}[];
  if(legacy.length){
    const path=join(dirname(db.info.path),'exports.json');
    const receipts:Record<string,string>=existsSync(path)?JSON.parse(readFileSync(path,'utf8')):{};
    for(const row of legacy)receipts[row.cluster_id]??=row.fingerprint;
    writeFileSync(`${path}.tmp`,JSON.stringify(receipts));renameSync(`${path}.tmp`,path);
    db.db.exec('DELETE FROM export_fingerprints');
  }
}

/** Publish sorted rows; freshness and export receipts live outside the graph. */
export function publishCanonical(db: GraphDb): void {
  if (db.info.path === ':memory:') return;
  migrateExportReceipts(db);
  const directory = mkdtempSync(join(dirname(db.info.path), '.canonical-'));
  const target = GraphDb.open({ root: db.info.root, path: join(directory, 'work.sqlite') });
  const output = join(directory, 'graph.sqlite');
  try {
    target.db.exec('PRAGMA foreign_keys=OFF');
    target.db.run('ATTACH DATABASE ? AS original', [db.info.path]);
    target.db.exec(`
      CREATE TEMP TABLE file_map AS SELECT id old, row_number() OVER (ORDER BY path) canonical FROM original.files;
      CREATE TEMP TABLE scope_map AS SELECT s.id old, row_number() OVER (ORDER BY f.canonical,s.off_start,s.off_end,s.kind,COALESCE(s.name,''),s.id) canonical FROM original.scopes s JOIN file_map f ON f.old=s.file_id;
      CREATE UNIQUE INDEX scope_old ON scope_map(old);
      CREATE UNIQUE INDEX file_old ON file_map(old);
    `);
    const tables = target.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'symbol_fts%' ORDER BY name").all() as {name:string}[];
    target.transaction(() => {
      for (const {name} of tables) {
        if (name === 'export_fingerprints') continue;
        const columns = target.db.prepare(`PRAGMA table_info("${name}")`).all() as {name:string;pk:number}[];
        const expression = (column:string):string => {
          if (name === 'files' && column === 'id') return '(SELECT canonical FROM file_map WHERE old=t.id)';
          if (name === 'scopes' && column === 'id') return '(SELECT canonical FROM scope_map WHERE old=t.id)';
          if (name === 'refs' && column === 'id') return "row_number() OVER (ORDER BY (SELECT canonical FROM file_map WHERE old=t.file_id),t.off,t.role,t.name,COALESCE(t.receiver,''),t.id)";
          if (column === 'file_id' || name === 'deps' && column === 'depends_on') return `(SELECT canonical FROM file_map WHERE old=t."${column}")`;
          if (column === 'scope_id' || name === 'scopes' && column === 'parent_id') return `(SELECT canonical FROM scope_map WHERE old=t."${column}")`;
          if (name === 'files' && column === 'mtime') return 'NULL';
          if (name === 'files' && column === 'indexed_at') return '0';
          if (name === 'meta' && column === 'value') return "CASE WHEN key IN ('indexed_at','resolved_at') THEN '0' ELSE value END";
          return `t."${column}"`;
        };
        const keys = columns.filter((column)=>column.pk).sort((a,b)=>a.pk-b.pk);
        target.db.exec(`INSERT INTO "${name}" SELECT ${columns.map((column)=>expression(column.name)).join(',')} FROM original."${name}" t ${name==='meta'?"WHERE key<>'root'":''} ORDER BY ${keys.map((column)=>columns.indexOf(column)+1).join(',')}`);
      }
      target.db.exec('INSERT INTO symbol_fts(symbol_id,name,qname,path,doc,source) SELECT symbol_id,name,qname,path,doc,source FROM original.symbol_fts ORDER BY symbol_id');
    });
    const violations = target.db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length) throw new Error(`Canonical graph has ${violations.length} foreign-key violations`);
    target.db.run('VACUUM INTO ?', [output]);
  } catch(error) { rmSync(directory,{recursive:true,force:true});throw error; } finally { target.close(); }
  const published=new Database(output);
  try { published.exec('PRAGMA journal_mode=WAL'); } finally { published.close(); }
  db.close();
  try {
    renameSync(output, db.info.path);
    for (const suffix of ['-wal','-shm']) rmSync(db.info.path+suffix,{force:true});
  } finally { rmSync(directory,{recursive:true,force:true}); }
}
