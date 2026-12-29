import { MAX_CHAIN_DEPTH, type Raw, applyPass, NOT_GLOBAL, nameable, KIND_FITS, count } from './sql.ts';
import { buildReceivers } from './bindings.ts';

/**
 * How many times the typed rungs may re-run as inference feeds itself.
 *
 * A local typed by what a call returns can type the next call's receiver, so one
 * pass leaves a chain half-resolved. Bounded rather than run to exhaustion:
 * sodium_compat's carry arithmetic is the longest chain measured and converges
 * in three.
 */
const MAX_INFERENCE_ROUNDS = 4;

/** `$this->run()`, `self::make()`, and any parameter with a type hint. */
function resolveTypedReceivers(raw: Raw, revisitWeak = false): void {
  applyPass(
    raw,
    `
    SELECT v.ref_id AS ref_id, MIN(s.id) AS sym
      FROM _recv v
      CROSS JOIN refs r     ON r.id = v.ref_id
                     AND (r.resolved_symbol IS NULL${revisitWeak ? ` OR r.confidence < 0.90` : ``})
      CROSS JOIN _sym bt    ON bt.id = v.target_symbol
      CROSS JOIN scopes csc ON csc.symbol_id = bt.id
      CROSS JOIN _sym s     ON s.scope_id = csc.id AND s.name = r.name AND ${KIND_FITS}
     GROUP BY v.ref_id
  `,
    0.9,
  );
}

/**
 * An indexed access on a typed PHP ArrayAccess object returns what its
 * `offsetGet` declaration says. This models the container class, not a blanket
 * assumption that every native PHP array is homogeneous.
 */
function resolveElementReceivers(raw: Raw, revisitWeak = false): void {
  applyPass(
    raw,
    `
    SELECT v.ref_id AS ref_id, MIN(member.id) AS sym
      FROM _recv v
      JOIN refs r ON r.id = v.ref_id
                 AND json_extract(r.meta, '$.containerReceiver') IS NOT NULL
                 AND (r.resolved_symbol IS NULL${revisitWeak ? ` OR r.confidence < 0.90` : ``})
      JOIN _sym container ON container.id = v.target_symbol
      JOIN scopes csc ON csc.symbol_id = container.id
      JOIN _sym getter ON getter.scope_id = csc.id AND getter.name = 'offsetGet'
      JOIN _rettype rt ON rt.sym = getter.id
      JOIN scopes esc ON esc.symbol_id = rt.type_sym
      JOIN _sym member ON member.scope_id = esc.id AND member.name = r.name
     GROUP BY v.ref_id
  `,
    0.9,
  );
}

/**
 * `class Child extends Base` in the same namespace has no `use` binding, so it
 * only resolves by name. That has to happen before the hierarchy is built from
 * these references, or _ancestors is empty and no inherited member resolves.
 */
function resolveTypeNames(raw: Raw): void {
  const TYPE_ROLES = `('new','extends','implements','return-type')`;
  applyPass(
    raw,
    `
    SELECT r.id AS ref_id, MIN(s.id) AS sym
      FROM refs r
      JOIN _target_files t ON r.file_id = t.file_id
      JOIN _sym s ON s.name = r.name AND s.klass = 'type' AND s.file_id = r.file_id
     WHERE r.resolved_symbol IS NULL AND r.role IN ${TYPE_ROLES} AND ${NOT_GLOBAL} AND ${nameable('r.file_id')}
       AND json_extract(r.meta, '$.external') IS NULL
     GROUP BY r.id HAVING count(DISTINCT s.id) = 1
  `,
    0.6,
  );

  applyPass(
    raw,
    `
    SELECT r.id AS ref_id, MIN(s.id) AS sym
      FROM refs r
      JOIN _filegrp fg ON fg.file_id = r.file_id
      JOIN _target_files t ON r.file_id = t.file_id
      JOIN _sym s ON s.name = r.name AND s.klass = 'type' AND s.grp = fg.grp
     WHERE r.resolved_symbol IS NULL AND r.role IN ${TYPE_ROLES} AND ${NOT_GLOBAL} AND ${nameable('r.file_id')}
       AND json_extract(r.meta, '$.external') IS NULL
       AND (s.file_id=r.file_id OR (s.is_module=0 AND fg.is_module=0))
     GROUP BY r.id HAVING count(DISTINCT s.id) = 1
  `,
    0.55,
  );
}

/**
 * The class hierarchy, from resolved extends/implements references.
 *
 * Only parents this pass can have settled: a relink also sees the guesses an
 * earlier run left in files it does not revisit.
 * `rank` orders where an inherited member is looked up: nearest first, a trait
 * before the parent class, and an interface, which holds no code, after both.
 * Parents equally near are looked up in the order the class names them.
 */
function buildAncestors(raw: Raw): void {
  raw.exec(`DROP TABLE IF EXISTS _parent`);
  raw.exec(`
    CREATE TEMP TABLE _parent AS
    SELECT owner.id AS child, p.id AS ancestor, ROW_NUMBER() OVER (PARTITION BY owner.id ORDER BY MIN(r.off)) / 100.0 AS place
      FROM refs r
      JOIN scopes sc  ON sc.id = r.scope_id
      JOIN _sym owner ON owner.id = sc.symbol_id
      JOIN _sym p     ON p.id = r.resolved_symbol
     WHERE r.role IN ('extends','implements') AND r.confidence >= 0.5
     GROUP BY owner.id, p.id
  `);
  raw.exec(`CREATE INDEX _parent_child ON _parent(child)`);

  raw.exec(`DROP TABLE IF EXISTS _ancestors`);
  raw.exec(`
    CREATE TEMP TABLE _ancestors AS
    WITH RECURSIVE up(child, ancestor, depth, place) AS (
      SELECT child, ancestor, 1, place FROM _parent
      UNION
      SELECT u.child, p.ancestor, u.depth + 1, u.place + p.place / pow(100, u.depth)
        FROM up u JOIN _parent p ON p.child = u.ancestor
       WHERE u.depth < ${MAX_CHAIN_DEPTH}
    )
    SELECT child, ancestor, MIN(depth) AS depth,
           MIN(depth * 2 + place) + CASE k.kind WHEN 'trait' THEN 0 WHEN 'interface' THEN ${MAX_CHAIN_DEPTH * 4} ELSE 1 END AS rank
      FROM up JOIN symbols k ON k.id = ancestor GROUP BY child, ancestor
  `);
  raw.exec(`CREATE INDEX _anc_child ON _ancestors(child, depth)`);
}

/** `$this->log->write()` where a parent class states what `$this->log` holds. */
function typeInheritedProperties(raw: Raw): number {
  return Number(
    raw
      .prepare(
        `
    INSERT OR IGNORE INTO _recv (ref_id, target_symbol, target_qname, kind, name)
    SELECT r.id, b.target_symbol, b.target_qname, b.kind, b.local_name
      FROM refs r
      JOIN _target_files t ON t.file_id = r.file_id
      JOIN _chain c        ON c.ref_id = r.id
      JOIN scopes sc       ON sc.id = c.scope_id AND sc.kind = 'class'
      CROSS JOIN _ancestors a    ON a.child = sc.symbol_id
      CROSS JOIN scopes asc      ON asc.symbol_id = a.ancestor
      CROSS JOIN bindings b      ON b.scope_id = asc.id AND b.local_name = r.receiver
     WHERE (r.receiver LIKE '$this->%' OR r.receiver LIKE 'this.%' OR r.receiver LIKE 'self.%')
     ORDER BY c.depth, a.rank
  `,
      )
      .run().changes,
  );
}

/**
 * `$this->model->term->save()` and `shop()->cart->add()`: the class of the
 * object holding the property, or a parent of it, states what the property is.
 */
function typeNestedProperties(raw: Raw): number {
  return Number(
    raw
      .prepare(
        `
    INSERT OR IGNORE INTO _recv (ref_id, target_symbol, target_qname, kind, name)
    WITH nested AS MATERIALIZED (
      SELECT r.id AS ref_id, r.file_id, json_extract(r.meta, '$.holderRefOff') AS holder_off,
             substr(r.receiver, 1, length(p.path) - 2) AS holder, '$this->' || substr(r.receiver, length(p.path) + 1) AS prop
        FROM refs r
        JOIN _target_files t ON t.file_id = r.file_id
        JOIN (SELECT id, rtrim(receiver, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_') AS path
                FROM refs WHERE receiver LIKE '%->%') p ON p.id = r.id
       WHERE r.role = 'call' AND r.resolved_symbol IS NULL AND p.path LIKE '%->' AND p.path != '$this->'
         AND r.id NOT IN (SELECT ref_id FROM _recv)
    ), held AS (
      SELECT n.ref_id, n.prop, (
               SELECT b.target_symbol FROM _chain c JOIN _bind b ON b.scope_id = c.scope_id AND b.local_name = n.holder
                WHERE c.ref_id = n.ref_id ORDER BY c.depth, b.target_symbol IS NULL, b.inferred LIMIT 1) AS type_sym
        FROM nested n WHERE n.holder_off IS NULL
      UNION ALL
      SELECT n.ref_id, n.prop, rt.type_sym
        FROM nested n
        CROSS JOIN refs i ON i.file_id = n.file_id AND i.off = n.holder_off
        JOIN _rettype rt  ON rt.sym = i.resolved_symbol
    )
    SELECT h.ref_id, b.target_symbol, b.target_qname, b.kind, b.local_name
      FROM held h
      JOIN (SELECT child, ancestor, rank FROM _ancestors UNION ALL SELECT id, id, 0 FROM symbols WHERE kind = 'class') a ON a.child = h.type_sym
      JOIN scopes asc ON asc.symbol_id = a.ancestor
      JOIN bindings b ON b.scope_id = asc.id AND b.local_name = h.prop
     WHERE h.type_sym IS NOT NULL
     ORDER BY a.rank
  `,
      )
      .run().changes,
  );
}

/** `abstract function get();` only asks for a `get`, so one with code comes first. */
const NO_CODE = `CASE WHEN (SELECT signature FROM symbols WHERE id = s.id) LIKE '%abstract %function%' THEN ${MAX_CHAIN_DEPTH * 2} ELSE 0 END`;

/** A member missing from the receiver's own class, found on an ancestor. */
function resolveInherited(raw: Raw, revisitWeak = false): void {
  applyPass(
    raw,
    `
    SELECT v.ref_id AS ref_id, s.id AS sym, MIN(a.rank + ${NO_CODE}) AS d
      FROM _recv v
      JOIN refs r       ON r.id = v.ref_id
                       AND (r.resolved_symbol IS NULL${revisitWeak ? ` OR r.confidence < 0.88` : ``})
      JOIN _sym bt      ON bt.id = v.target_symbol
      CROSS JOIN _ancestors a ON a.child = bt.id
      CROSS JOIN scopes asc   ON asc.symbol_id = a.ancestor
      CROSS JOIN _sym s       ON s.scope_id = asc.id AND s.name = r.name AND ${KIND_FITS}
     GROUP BY v.ref_id
  `,
    0.88,
  );
}

/**
 * The typed rungs, run until inference stops feeding itself.
 *
 * `first` builds the tables that only need building once -- the type references
 * the hierarchy is derived from, and the hierarchy itself.
 */
export function inferTypes(raw: Raw, progress: (phase: string) => void, first: boolean): void {
  for (let round = 0; round < MAX_INFERENCE_ROUNDS; round++) {
    // Every pass gets a label in every round. Two of these used to run inside
    // the previous pass's label, which hid where the time went: a profile
    // blamed `type names` for 290s of a 337s resolve, and `type names` had
    // nothing to do at all.
    progress('return type table');
    buildReturnTypes(raw, first ? 0.5 : 0.45);

    progress('container element receivers');
    resolveElementReceivers(raw, !first);

    progress('typed receivers');
    resolveTypedReceivers(raw, !first);

    if (first && round === 0) {
      // Type references must resolve before the hierarchy is built from them.
      progress('type names');
      resolveTypeNames(raw);

      progress('ancestors');
      buildAncestors(raw);
    }
    if (typeInheritedProperties(raw) + typeNestedProperties(raw) > 0) resolveTypedReceivers(raw, !first);

    progress('inherited members');
    resolveInherited(raw, !first);

    // Needs _ancestors, so it runs with the inherited pass rather than with the
    // typed-receiver pass it belongs to on the ladder.
    progress('class receivers');
    resolveStaticReceivers(raw);

    progress('chained receivers');
    resolveChainedReceivers(raw);

    progress('return types');
    if (propagateReturnTypes(raw) === 0) break;
    buildReceivers(raw);
  }
}

/**
 * A receiver that is a class name, not a variable.
 *
 * `ParagonIE_Sodium_Crypto32::box_secretkey($keypair)` states its target
 * exactly, and nothing bound the name `ParagonIE_Sodium_Crypto32` -- so every
 * pass above skips it and the name rungs see a bare `box_secretkey`, which
 * `ParagonIE_Sodium_Crypto` also declares. The receiver is the answer, and it is
 * written at the call site.
 *
 * Only a receiver *nothing binds* is read this way: a binding is stronger
 * evidence and has already been tried. In PHP the two cases cannot even collide
 * (a variable starts with `$`); in JavaScript and Python a local could shadow a
 * class name, and if one does, its binding wins here.
 *
 * The type must be unambiguous -- declared in this file, in its PHP namespace,
 * or unique in the interop group. Otherwise this abstains, because picking one
 * is exactly the guess the ladder below already makes worse.
 */
export function buildStaticCandidates(raw: Raw): void {
  raw.exec('DROP TABLE IF EXISTS _static_candidates');
  raw.exec(`
    CREATE TEMP TABLE _static_candidates AS
    WITH candidates AS (
      SELECT r.id ref_id, t.id sym, t.file_id = r.file_id local, t.qname = n.prefix || t.name near
        FROM refs r
        JOIN _target_files tf ON tf.file_id = r.file_id
        JOIN _filegrp fg ON fg.file_id = r.file_id
        LEFT JOIN _filens n ON n.file_id = r.file_id
        JOIN _sym t ON t.klass = 'type' AND t.grp = fg.grp
                   AND t.name = r.receiver
                   AND (t.file_id=r.file_id OR (t.is_module=0 AND fg.is_module=0))
                   AND (n.prefix IS NULL OR t.qname IN (t.name, n.prefix || t.name))
       WHERE r.receiver IS NOT NULL
      UNION ALL
      SELECT r.id ref_id, t.id sym, t.file_id = r.file_id local, t.qname = n.prefix || t.name near
        FROM refs r
        JOIN _target_files tf ON tf.file_id = r.file_id
        JOIN _filegrp fg ON fg.file_id = r.file_id
        LEFT JOIN _filens n ON n.file_id = r.file_id
        JOIN _sym t ON t.klass = 'type' AND t.grp = fg.grp
                   AND t.qname = ltrim(r.receiver, '\\')
                   AND (t.file_id=r.file_id OR (t.is_module=0 AND fg.is_module=0))
       WHERE r.receiver IS NOT NULL
    )
    -- Its own file first, then its own namespace, then the only one there is.
    SELECT ref_id, CASE
        WHEN count(DISTINCT CASE WHEN local THEN sym END) = 1 THEN MIN(CASE WHEN local THEN sym END)
        WHEN count(DISTINCT CASE WHEN near THEN sym END) = 1 THEN MIN(CASE WHEN near THEN sym END)
        ELSE MIN(sym) END sym
      FROM candidates GROUP BY ref_id
    HAVING count(DISTINCT sym) = 1 OR count(DISTINCT CASE WHEN local THEN sym END) = 1
        OR count(DISTINCT CASE WHEN near THEN sym END) = 1
  `);
  raw.exec('CREATE UNIQUE INDEX _static_candidates_ref ON _static_candidates(ref_id)');
}

function buildStaticReceivers(raw: Raw): void {
  // Declaration names and module reachability stay fixed during inference.
  // Only binding shadowing and the unresolved worklist change between rounds.
  raw.exec('DROP TABLE IF EXISTS _recvtype');
  raw.exec(`
    CREATE TEMP TABLE _recvtype AS
    SELECT c.ref_id, c.sym FROM _static_candidates c CROSS JOIN refs r ON r.id=c.ref_id
    WHERE r.resolved_symbol IS NULL
      AND r.id NOT IN (SELECT ref_id FROM _recv)
      AND json_extract(r.meta, '$.external') IS NULL
  `);
  raw.exec(`CREATE UNIQUE INDEX _recvtype_ref ON _recvtype(ref_id)`);
}

function resolveStaticReceivers(raw: Raw): void {
  buildStaticReceivers(raw);

  applyPass(
    raw,
    `
    SELECT v.ref_id AS ref_id, MIN(s.id) AS sym
      FROM _recvtype v
      JOIN refs r     ON r.id = v.ref_id AND r.resolved_symbol IS NULL
      JOIN scopes csc ON csc.symbol_id = v.sym
      JOIN _sym s     ON s.scope_id = csc.id AND s.name = r.name AND ${KIND_FITS}
     GROUP BY v.ref_id
  `,
    0.87,
  );

  applyPass(
    raw,
    `
    SELECT v.ref_id AS ref_id, s.id AS sym, MIN(a.rank + ${NO_CODE}) AS d
      FROM _recvtype v
      JOIN refs r       ON r.id = v.ref_id AND r.resolved_symbol IS NULL
      JOIN _ancestors a ON a.child = v.sym
      JOIN scopes asc   ON asc.symbol_id = a.ancestor
      JOIN _sym s       ON s.scope_id = asc.id AND s.name = r.name AND ${KIND_FITS}
     GROUP BY v.ref_id
  `,
    0.86,
  );
}

/**
 * A receiver that is itself a call.
 *
 * `$s0->addInt(1 << 20)->shiftRight(21)` -- the receiver of `shiftRight` is not a
 * variable at all, so no binding could ever describe it, and the ladder saw a
 * bare `shiftRight` that two classes in sodium_compat declare. What the inner
 * call returns is the answer, and the inner call is a reference of its own with
 * its own resolution.
 *
 * The pack records where that inner reference is; this joins the two once it has
 * an answer, which is why both live inside the fixpoint loop. A fluent chain
 * resolves one link per round.
 */
/** These source facts stay fixed while targets evolve through inference. */
export function buildCallShapes(raw: Raw): void {
  raw.exec('DROP TABLE IF EXISTS _call_shape');
  raw.exec(`CREATE TEMP TABLE _call_shape AS
    SELECT r.id ref_id, r.scope_id, json_extract(r.meta,'$.assigns') assigns,
      json_extract(r.meta,'$.receiverRefOff') receiver_off
    FROM refs r JOIN _target_files t ON t.file_id=r.file_id
    WHERE json_extract(r.meta,'$.assigns') IS NOT NULL
      OR json_extract(r.meta,'$.receiverRefOff') IS NOT NULL`);
  raw.exec('CREATE UNIQUE INDEX _call_shape_ref ON _call_shape(ref_id)');
}

function resolveChainedReceivers(raw: Raw): void {
  // A construction hands on the class itself, a call what it returns.
  const HANDED_ON = `CASE WHEN k.kind = 'class' THEN k.id ELSE rt.type_sym END`;

  // `$this->a()->b()->c()` settles one call per pass.
  const settled = () =>
    count(
      raw,
      `SELECT count(*) c FROM _call_shape c JOIN refs r ON r.id = c.ref_id WHERE r.resolved_symbol IS NOT NULL`,
    );
  for (
    let hop = 0, before = -1, now = settled();
    hop < MAX_CHAIN_DEPTH && now !== before;
    hop++, before = now, now = settled()
  ) {
    applyPass(
      raw,
      `
      SELECT o.id AS ref_id, MIN(s.id) AS sym
        FROM _call_shape c
        CROSS JOIN refs o ON o.id=c.ref_id
        CROSS JOIN refs i ON i.file_id=o.file_id AND i.off=c.receiver_off
        JOIN symbols k   ON k.id = i.resolved_symbol AND i.confidence >= 0.45
        LEFT JOIN _rettype rt ON rt.sym = k.id
        CROSS JOIN scopes csc  ON csc.symbol_id = ${HANDED_ON}
        CROSS JOIN _sym s      ON s.scope_id = csc.id AND s.name = o.name AND (s.lang <> 'php' OR s.klass = 'method')
       WHERE o.resolved_symbol IS NULL
         AND c.receiver_off IS NOT NULL
       GROUP BY o.id
    `,
      0.89,
    );

    applyPass(
      raw,
      `
      SELECT o.id AS ref_id, s.id AS sym, MIN(a.rank + ${NO_CODE}) AS d
        FROM _call_shape c
        CROSS JOIN refs o ON o.id=c.ref_id
        CROSS JOIN refs i ON i.file_id=o.file_id AND i.off=c.receiver_off
        JOIN symbols k    ON k.id = i.resolved_symbol AND i.confidence >= 0.45
        LEFT JOIN _rettype rt ON rt.sym = k.id
        CROSS JOIN _ancestors a ON a.child = ${HANDED_ON}
        CROSS JOIN scopes asc   ON asc.symbol_id = a.ancestor
        CROSS JOIN _sym s       ON s.scope_id = asc.id AND s.name = o.name AND (s.lang <> 'php' OR s.klass = 'method')
       WHERE o.resolved_symbol IS NULL
         AND c.receiver_off IS NOT NULL
       GROUP BY o.id
    `,
      0.89,
    );
  }
}

/**
 * The type a local gets from the call it was assigned.
 *
 * `$carry10 = $s10->shiftRight(21)` says exactly what `$carry10` is, in a way no
 * annotation in the file does: whatever `shiftRight` returns. sodium_compat is
 * PHP 5 code and declares no return types at all, so the answer lives in the
 * `@return` docblock -- which the PHP pack now emits as an ordinary return-type
 * reference, resolved by the same ladder as everything else.
 *
 * The pack records which local each call's result flows into; this joins that to
 * what the call resolved to. Only a declaration counts as the answer -- one
 * return type per function, agreed by everything the function says about itself,
 * and one type per local. Two calls assigning different types to one name leave
 * it untyped, the same rule a `new` gets.
 *
 * Returns how many bindings it typed, which is what stops the loop.
 */
/**
 * What each function returns, from its own declaration.
 *
 * A resolved return-type reference, which is either a declared return type or --
 * for code older than those, which is most of WordPress -- an `@return` docblock
 * the pack emits as an ordinary reference. One type per function, agreed by
 * everything the function says about itself.
 *
 * A relink also sees the answers earlier runs left in files it does not
 * revisit. `weakest` leaves out those a fresh index would not have yet, above
 * all the ambiguous rung's guesses, so both reach the same graph.
 */
function buildReturnTypes(raw: Raw, weakest: number): void {
  raw.exec(`DROP TABLE IF EXISTS _rettype`);
  raw.exec(`
    CREATE TEMP TABLE _rettype AS
    SELECT o.symbol_id AS sym, MIN(t.id) AS type_sym, MIN(t.qname) AS type_qname
      FROM refs r
      JOIN _scope_owner o ON o.scope_id = r.scope_id
      JOIN _sym t        ON t.id = r.resolved_symbol AND t.klass = 'type' AND t.respelled = 0
     WHERE r.role = 'return-type' AND r.confidence >= ${weakest}
     GROUP BY o.symbol_id
    HAVING count(DISTINCT r.resolved_symbol) = 1
    UNION ALL
    SELECT m.id, k.id, k.qname FROM symbols m JOIN scopes sc ON sc.id = m.scope_id JOIN symbols k ON k.id = sc.symbol_id
     WHERE json_extract(m.meta, '$.returnsSelf') = 1
  `);
  raw.exec(`CREATE UNIQUE INDEX _rettype_sym ON _rettype(sym)`);
}

function propagateReturnTypes(raw: Raw): number {
  raw.exec(`DROP TABLE IF EXISTS _flow`);
  raw.exec(`
    CREATE TEMP TABLE _flow AS
    SELECT c.scope_id AS scope_id,
           c.assigns AS local_name,
           MIN(rt.type_sym) AS type_sym,
           MIN(rt.type_qname) AS type_qname
      FROM _call_shape c
      CROSS JOIN refs r ON r.id=c.ref_id
      CROSS JOIN _rettype rt ON rt.sym=r.resolved_symbol
     WHERE c.assigns IS NOT NULL AND c.scope_id IS NOT NULL
     GROUP BY c.scope_id, c.assigns
    HAVING count(DISTINCT rt.type_sym) = 1
  `);
  raw.exec(`CREATE UNIQUE INDEX _flow_key ON _flow(scope_id, local_name)`);

  // Written into a temp table, and only where nothing states a type already: an
  // annotation, a `new` or a catch clause is written down at the site and beats
  // an inference.
  raw.exec(`
    INSERT OR REPLACE INTO _inferred (scope_id, local_name, target_qname, target_symbol)
    SELECT f.scope_id, f.local_name, f.type_qname, f.type_sym
      FROM _flow f
     WHERE NOT EXISTS (
       SELECT 1 FROM bindings b
        WHERE b.scope_id = f.scope_id AND b.local_name = f.local_name
          AND b.target_qname IS NOT NULL
     )
       AND NOT EXISTS (
       SELECT 1 FROM _inferred i
        WHERE i.scope_id = f.scope_id AND i.local_name = f.local_name
          AND i.target_qname = f.type_qname
     )
  `);
  return raw.query<{ c: number }, []>(`SELECT changes() c`).get()?.c ?? 0;
}
