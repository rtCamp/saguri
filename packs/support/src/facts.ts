import { entityId, type GraphDb } from '@saguri/core';
import { scanSecrets } from '../../../packages/indexer/src/secrets.ts';

export interface Literal {
  kind: string;
  value?: any;
  line?: number;
  properties?: Record<string, Literal>;
  target?: string;
  raw?: string;
  late?: boolean;
  parent?: boolean;
  fallback?: string;
  trait?: boolean;
  constant?: string;
  confidence?: number;
  concat?: Literal[];
}
export interface Call {
  id: number;
  name: string;
  receiver: string | null;
  args: Literal[];
  path: string;
  line: number;
  scope: number;
  owner: string;
  meta: Record<string, any>;
}
export class Facts {
  readonly db: GraphDb;
  readonly framework: string;
  entities = 0;
  edges = 0;
  notes: string[] = [];
  readonly constants: ConstantFolder;
  constructor(db: GraphDb, framework: string) {
    this.db = db;
    this.framework = framework;
    this.constants = new ConstantFolder(db, this.notes);
  }
  /** Adds an entity. A bare mention, with no owner or meta, never clears what its definition stored. */
  entity(
    kind: string,
    name: string,
    owner: string | null = null,
    meta: Record<string, unknown> = {},
  ): string {
    name = scanSecrets(name).source;
    const id = entityId(this.framework, kind, name);
    this.db.db.run(
      "INSERT INTO entities(id,framework,kind,name,defined_by,meta) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET defined_by=excluded.defined_by,meta=excluded.meta WHERE excluded.defined_by IS NOT NULL OR excluded.meta<>'{}'",
      [id, this.framework, kind, name, owner, scanSecrets(JSON.stringify(meta)).source],
    );
    this.entities++;
    return id;
  }
  edge(src: string, dst: string, kind: string, confidence = 1, meta: Record<string, unknown> = {}): void {
    this.db.db.run(
      'INSERT INTO edges(src,dst,type,confidence,weight,meta) VALUES(?,?,?,?,1,?) ON CONFLICT(src,dst,type) DO UPDATE SET confidence=excluded.confidence,meta=excluded.meta,weight=1',
      [src, dst, `${this.framework}:${kind}`, confidence, scanSecrets(JSON.stringify(meta)).source],
    );
    this.edges++;
  }
  entry(id: string, kind: string): void {
    this.db.db.run('INSERT OR IGNORE INTO entry_points VALUES(?,?)', [id, `${this.framework}:${kind}`]);
  }
  lookup(name: string, path?: string): string | null {
    let rows = this.db.db
      .prepare(
        "SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE (s.qname=? OR s.name=?) AND s.kind != 'file' AND (? IS NULL OR f.path=?) ORDER BY s.id LIMIT 2",
      )
      .all(name, name, path ?? null, path ?? null) as { id: string }[];
    if (rows.length !== 1 && path)
      rows = this.db.db
        .prepare("SELECT id FROM symbols WHERE (qname=? OR name=?) AND kind != 'file' ORDER BY id LIMIT 2")
        .all(name, name) as { id: string }[];
    return rows.length === 1 ? rows[0]!.id : null;
  }
  callback(arg: Literal | undefined, call: Call): string | null {
    if (!arg) return null;
    if (arg.kind === 'closure') {
      const rows = this.db.db
        .prepare(
          "SELECT s.id FROM symbols s JOIN files f ON f.id=s.file_id WHERE f.path=? AND s.line_start=? AND s.kind IN ('function','method') ORDER BY s.id LIMIT 2",
        )
        .all(call.path, arg.line ?? call.line) as { id: string }[];
      return rows.length === 1 ? rows[0]!.id : null;
    }
    if (typeof arg.value === 'string') return this.lookup(arg.value.replace(/^['"]|['"]$/g, ''), call.path);
    if (Array.isArray(arg.value) && arg.value.length === 2)
      return this.lookup(`${arg.value[0]}::${arg.value[1]}`, call.path);
    return null;
  }
  calls(names: readonly string[]): Call[] {
    if (!names.length) return [];
    const rows = this.db.db
      .prepare(
        `WITH RECURSIVE owners(scope_id,cur,depth) AS (
      SELECT DISTINCT scope_id,scope_id,0 FROM refs WHERE name IN (${names.map(() => '?').join(',')}) AND scope_id IS NOT NULL
      UNION ALL SELECT o.scope_id,s.parent_id,o.depth+1 FROM owners o JOIN scopes s ON s.id=o.cur WHERE s.parent_id IS NOT NULL AND o.depth<64
    ), nearest AS (SELECT o.scope_id, sc.symbol_id, MIN(o.depth) depth FROM owners o JOIN scopes sc ON sc.id=o.cur WHERE sc.symbol_id IS NOT NULL GROUP BY o.scope_id)
    SELECT r.id,r.name,r.receiver,r.meta,f.path,r.line,r.scope_id scope,n.symbol_id owner FROM refs r JOIN files f ON f.id=r.file_id JOIN nearest n ON n.scope_id=r.scope_id WHERE r.name IN (${names.map(() => '?').join(',')}) ORDER BY f.path,r.off,r.id`,
      )
      .all(...names, ...names) as any[];
    return rows.map((row) => {
      const meta = JSON.parse(row.meta);
      return { ...row, meta, args: this.constants.fold(meta.args ?? []) };
    });
  }
  /** Files a pack reads for facts; test fixtures (a block.json under tests/) are not the product's. */
  files(pattern: string): { path: string }[] {
    return this.db.db
      .prepare("SELECT path FROM files WHERE path GLOB ? AND provenance<>'test' ORDER BY path")
      .all(pattern) as { path: string }[];
  }
}
export function literal(arg: Literal | undefined): string | null {
  return arg?.kind === 'string' && typeof arg.value === 'string' ? arg.value : null;
}

/**
 * Replaces each constant argument (`self::HOOK`, `Foo::HOOK`, `MY_HOOK`) whose
 * value is one string literal with that string.
 *
 * Done when a pass reads the arguments, not during extraction: the declaration
 * is often in another file, in a parent class, or later in the same file, and a
 * pass sees the whole graph. A constant with no string value, or with two
 * definitions that disagree, stays a `const` argument -- naming a hook after a
 * guess would attach handlers to something that never fires.
 *
 * The folded argument keeps the written expression in `constant`, and
 * `confidence` 0.9 for `static::`, which a subclass can redeclare.
 */
export class ConstantFolder {
  readonly #db: GraphDb;
  readonly #notes: string[];
  readonly #cache = new Map<string, string | null>();
  #definitions: Map<string, Definitions> | undefined;
  #assigns: Map<string, Set<string>> | undefined;
  #subclasses: Map<string, string[]> | undefined;
  #hierarchy:
    | Map<string, { kind: string; extends: string[]; traits: string[]; inherited: string[] }>
    | undefined;
  constructor(db: GraphDb, notes: string[]) {
    this.#db = db;
    this.#notes = notes;
  }

  fold(args: Literal[]): Literal[] {
    if (!args.some((arg) => arg?.kind === 'const' || Array.isArray(arg?.concat))) return args;
    return args.map((arg) => this.foldOne(arg));
  }

  /**
   * One argument: a constant, or a concatenation (or lone `$this->name`) whose
   * pieces all fold, becomes a string. A concatenation that only partly folds
   * keeps its folded pieces, so a pass can still read it as a pattern.
   */
  foldOne(arg: Literal): Literal {
    if (arg?.kind === 'const' && typeof arg.target === 'string') {
      const value = this.value(arg);
      return value === null
        ? arg
        : {
            kind: 'string',
            value,
            constant: arg.raw ?? arg.target,
            ...(arg.late ? { confidence: 0.9 } : {}),
          };
    }
    if (!Array.isArray(arg?.concat)) return arg;
    const parts = arg.concat.map((part) =>
      part.kind === 'property' ? this.#propertyPart(part) : this.foldOne(part),
    );
    if (parts.every((part) => part.kind === 'string' && typeof part.value === 'string')) {
      const late = parts.some((part) => part.confidence !== undefined && part.confidence < 1);
      return {
        kind: 'string',
        value: parts.map((part) => part.value).join(''),
        constant: arg.value ?? arg.raw,
        ...(late ? { confidence: 0.9 } : {}),
      };
    }
    return { ...arg, concat: parts };
  }

  /**
   * `$this->name` as the string default its class declares, when nothing in
   * that class, its ancestors or its subclasses reassigns it, and no subclass
   * redeclares a different default: `$this` may be any subclass instance, so
   * `parent::__construct(); $this->namespace = 'v2';` in a child changes the
   * value a parent method reads. Writes from outside (`$obj->name = ...`) are
   * not recorded, so the result still carries confidence 0.9.
   */
  #propertyPart(part: Literal): Literal {
    const target = part.target!;
    const split = target.lastIndexOf('::');
    const name = target.slice(split + 3);
    const owners = part.trait
      ? this.#users(target.slice(0, split).toLowerCase())
      : [target.slice(0, split).toLowerCase()];
    const assigns = (cls: string) => this.#lineage(cls).some((c) => this.#assigned().get(c)?.has(name));
    if (!owners.length || owners.some(assigns)) return part;
    const value = this.value(part);
    if (value === null) return part;
    const property = target.slice(split + 2);
    for (const sub of owners.flatMap((cls) => this.#descendants(cls))) {
      if (assigns(sub) || this.value({ kind: 'property', target: `${sub}::${property}` }) !== value)
        return part;
    }
    return { kind: 'string', value, constant: part.raw ?? target, confidence: 0.9 };
  }

  /** Every class or trait whose lineage includes `cls`, excluding `cls` itself. */
  #descendants(cls: string): string[] {
    if (!this.#subclasses) {
      this.#bases([], 'traits');
      this.#subclasses = new Map();
      for (const c of this.#hierarchy!.keys()) {
        for (const base of this.#lineage(c))
          if (base !== c) this.#subclasses.set(base, [...(this.#subclasses.get(base) ?? []), c]);
      }
    }
    return this.#subclasses.get(cls) ?? [];
  }

  /** A class, the traits it composes and everything it inherits, nearest first. */
  #lineage(cls: string): string[] {
    const out: string[] = [];
    let level = [cls];
    for (let depth = 0; depth < 8 && level.length; depth++) {
      const composed = this.#composed(level).filter((c) => !out.includes(c));
      out.push(...composed);
      level = this.#bases(composed, 'inherited');
    }
    return out;
  }

  /** Properties each class reassigns through `$this->name = ...`. */
  #assigned(): Map<string, Set<string>> {
    if (this.#assigns) return this.#assigns;
    this.#assigns = new Map();
    const rows = this.#db.db
      .prepare(
        "SELECT s.qname, json_extract(s.meta,'$.assigns') AS assigns FROM symbols s JOIN files f ON f.id=s.file_id WHERE json_type(s.meta,'$.assigns')='array' AND f.lang='php'",
      )
      .all() as { qname: string; assigns: string }[];
    for (const row of rows)
      this.#assigns.set(row.qname.toLowerCase(), new Set(JSON.parse(row.assigns) as string[]));
    return this.#assigns;
  }

  value(arg: Literal): string | null {
    const key = `${arg.trait ? '~' : ''}${arg.parent ? '^' : ''}${arg.target}|${arg.fallback ?? ''}`;
    if (!this.#cache.has(key)) this.#cache.set(key, this.#lookup(arg));
    return this.#cache.get(key)!;
  }

  #lookup(arg: Literal): string | null {
    const target = arg.target!;
    const split = target.lastIndexOf('::');
    if (split < 0) {
      // PHP falls back to the global constant only when the namespaced one is
      // not declared at all -- not when it is declared with a value we cannot read.
      for (const name of [target, arg.fallback].filter((n): n is string => !!n)) {
        const found = this.#table().get(canonical(name));
        if (found) return this.#single(found, name);
      }
      return null;
    }
    const constant = target.slice(split + 2);
    const own = target.slice(0, split).toLowerCase();
    if (arg.trait) {
      // `self::`, `static::` and `parent::` in a trait method mean the class
      // that uses the trait. Every such class must agree, or the name is
      // whichever class the call runs in and is not stated once.
      const users = this.#users(own);
      if (users.length) {
        const values = users.map((cls) =>
          this.value({ ...arg, trait: false, target: `${cls}::${constant}` }),
        );
        const distinct = new Set(values);
        if (distinct.size === 1 && values[0] !== null) return values[0]!;
        if (distinct.size > 1)
          this.#notes.push(
            `constant ${arg.raw ?? target} differs between the classes using ${target.slice(0, split)}; not folded`,
          );
        return null;
      }
      // An unused trait: only its own declaration can name the constant, and
      // `parent::` names nothing.
      if (arg.parent) return null;
    }
    // `parent::` starts at the class this one extends, not at its interfaces or traits.
    let classes = arg.parent ? this.#bases([own], 'extends') : [own];
    const seen = new Set<string>();
    // Inherited through extends/implements, nearest first. A used trait's
    // constants, nested traits included, are composed into the class that uses
    // it, so they sit at that class's level, ahead of anything it inherits. The
    // first level that declares the constant decides, whatever it holds.
    for (let depth = 0; depth < 8 && classes.length; depth++) {
      const level = this.#composed(classes).filter((cls) => !seen.has(cls));
      level.forEach((cls) => seen.add(cls));
      const found = level
        .map((cls) => this.#table().get(`${cls}::${constant}`))
        .filter((d): d is Definitions => !!d);
      if (found.length)
        return this.#single(
          { values: new Set(found.flatMap((d) => [...d.values])), unknown: found.some((d) => d.unknown) },
          target,
        );
      classes = this.#bases(level, 'inherited');
    }
    return null;
  }

  /**
   * The classes that compose a trait, directly or through another trait: what
   * `self::` in its methods refers to.
   */
  #users(trait: string): string[] {
    this.#bases([], 'traits');
    const users = new Set<string>();
    const pending = [trait];
    const visited = new Set(pending);
    while (pending.length) {
      const current = pending.pop()!;
      for (const [cls, entry] of this.#hierarchy!) {
        if (!entry.traits.includes(current) || visited.has(cls)) continue;
        visited.add(cls);
        if (entry.kind === 'trait') pending.push(cls);
        else users.add(cls);
      }
    }
    return [...users].sort();
  }

  /** Each class with every trait it uses, directly or through another trait. */
  #composed(classes: string[]): string[] {
    const out = [...new Set(classes)];
    for (let i = 0; i < out.length; i++) {
      for (const trait of this.#bases([out[i]!], 'traits')) if (!out.includes(trait)) out.push(trait);
    }
    return out;
  }

  /** The one string a constant holds, or null when a definition is unreadable or two disagree. */
  #single(found: Definitions, name: string): string | null {
    if (!found.unknown && found.values.size === 1) return [...found.values][0]!;
    if (found.values.size > 1 || (found.unknown && found.values.size))
      this.#notes.push(`constant ${name} has conflicting definitions; not folded`);
    return null;
  }

  /**
   * Every constant definition, by canonical name: `const` declarations and
   * calls to the global `define()`. A definition whose value is not one string
   * literal is kept as `unknown`, so it still blocks a guess.
   */
  #table(): Map<string, Definitions> {
    if (this.#definitions) return this.#definitions;
    const table = new Map<string, Definitions>();
    const add = (name: string, value: string | null) => {
      const key = canonical(name.replace(/^\\+/, ''));
      const entry = table.get(key) ?? { values: new Set<string>(), unknown: false };
      if (value === null) entry.unknown = true;
      else entry.values.add(value);
      table.set(key, entry);
    };
    const declared = this.#db.db
      .prepare(
        "SELECT s.qname, CASE WHEN json_type(s.meta,'$.value')='text' THEN json_extract(s.meta,'$.value') END AS value FROM symbols s JOIN files f ON f.id=s.file_id WHERE s.kind='constant' AND f.lang='php'",
      )
      .all() as { qname: string; value: string | null }[];
    for (const row of declared) add(row.qname, row.value);
    // Property defaults, keyed `Class::$name`. One declared without a string
    // default is unknown: it shadows whatever a parent declares.
    const properties = this.#db.db
      .prepare(
        "SELECT s.qname, CASE WHEN json_type(s.meta,'$.value')='text' THEN json_extract(s.meta,'$.value') END AS value FROM symbols s JOIN files f ON f.id=s.file_id WHERE s.kind='property' AND s.qname LIKE '%::$%' AND f.lang='php'",
      )
      .all() as { qname: string; value: string | null }[];
    for (const row of properties) add(row.qname, row.value);
    // Only the builtin: not `$x->define()`, `Foo::define()`, `Ns\define()`, or an
    // unqualified call that may mean a user function named define.
    const calls = this.#db.db
      .prepare(
        `SELECT r.meta, r.resolved_symbol IS NOT NULL AS bound FROM refs r JOIN files f ON f.id=r.file_id
      WHERE lower(r.name)='define' AND r.role='call' AND r.receiver IS NULL AND f.lang='php'`,
      )
      .all() as { meta: string; bound: number }[];
    const userDefine = !!this.#db.db
      .prepare(
        "SELECT 1 FROM symbols s JOIN files f ON f.id=s.file_id WHERE s.kind='function' AND lower(s.name)='define' AND f.lang='php' LIMIT 1",
      )
      .get();
    for (const row of calls) {
      const meta = JSON.parse(row.meta);
      if (typeof meta.qualified === 'string') {
        // `\define(...)` is the builtin whatever the resolver bound it to; a
        // global function cannot be redeclared, so no user one can share the name.
        if (meta.qualified.toLowerCase() !== 'define') continue;
      } else if (row.bound || userDefine) {
        // An unqualified call in a namespace may mean a user `define`; when one exists, trust none.
        continue;
      }
      const args = (meta.args ?? []) as Literal[];
      const name = literal(args[0]);
      if (name !== null) add(name, literal(args[1]));
    }
    return (this.#definitions = table);
  }

  /**
   * Direct bases of each class: the `extends` target only, the traits it uses,
   * or what it inherits (extends and implemented interfaces, not traits).
   */
  #bases(classes: string[], which: 'extends' | 'traits' | 'inherited'): string[] {
    if (!this.#hierarchy) {
      this.#hierarchy = new Map();
      // `use Trait;` is stored with role 'implements'; the target's kind tells them apart.
      const rows = this.#db.db
        .prepare(
          `SELECT DISTINCT c.qname child, c.kind child_kind, r.role, p.qname parent, p.kind parent_kind FROM symbols c JOIN scopes sc ON sc.symbol_id=c.id
        JOIN refs r ON r.scope_id=sc.id AND r.role IN ('extends','implements') JOIN symbols p ON p.id=r.resolved_symbol
        WHERE c.kind IN ('class','interface','trait','enum') ORDER BY p.qname`,
        )
        .all() as { child: string; child_kind: string; role: string; parent: string; parent_kind: string }[];
      for (const row of rows) {
        const key = row.child.toLowerCase();
        const entry = this.#hierarchy.get(key) ?? {
          kind: row.child_kind,
          extends: [],
          traits: [],
          inherited: [],
        };
        const parent = row.parent.toLowerCase();
        if (row.role === 'extends') entry.extends.push(parent);
        if (row.parent_kind === 'trait') entry.traits.push(parent);
        else entry.inherited.push(parent);
        this.#hierarchy.set(key, entry);
      }
    }
    return classes.flatMap((cls) => this.#hierarchy!.get(cls)?.[which] ?? []);
  }
}

interface Definitions {
  values: Set<string>;
  unknown: boolean;
}

/**
 * A constant's name with the case PHP ignores folded away: class and namespace
 * names are case-insensitive, the constant's own name is not.
 */
function canonical(name: string): string {
  const split = name.lastIndexOf('::');
  if (split >= 0) return `${name.slice(0, split).toLowerCase()}${name.slice(split)}`;
  const slash = name.lastIndexOf('\\');
  return slash >= 0 ? `${name.slice(0, slash).toLowerCase()}${name.slice(slash)}` : name;
}
