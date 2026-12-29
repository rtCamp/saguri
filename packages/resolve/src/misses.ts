import { type Raw, count } from './sql.ts';

/**
 * Member references whose receiver has a type, where the type did not answer.
 *
 * Two rungs above this one already tried the receiver's type: its own class,
 * then its ancestors. If neither had the member, every rung below is strictly
 * worse than silence, because they all match on a bare name and the one thing
 * we know for certain is which type the receiver is. Falling through let
 * `catch (Exception $e) { $e->getMessage() }` reach
 * `AiClient\Results\DTO\Candidate::getMessage` -- an unrelated class in a
 * bundled dependency, picked because it was the only `getMessage` in the
 * repository. Twice, on WordPress core.
 *
 * Not knowing the type and knowing it are different situations, and this is the
 * distinction the earlier attempt got wrong. Refusing the name rungs for *every*
 * receiver was measured and rejected: it cost seven correct answers to remove
 * two wrong ones, because `$phpmailer->addCC()` and `$wpdb->tables()` have no
 * binding at all, and the name rungs are exactly what resolves them. A receiver
 * with no type is left alone here. Only a receiver whose type was stated, and
 * did not contain the member, is taken off the ladder.
 *
 * The type is recorded as the external module, which is the honest answer to
 * "where does this go": into `Exception`, whose members this index does not
 * hold -- PHPMailer's own Exception class is indexed, but the `getMessage` it
 * inherits from PHP's belongs to the runtime.
 */
export function markTypedReceiverMisses(raw: Raw): number {
  raw.exec(`DROP TABLE IF EXISTS _recv_typed`);
  raw.exec(`
    CREATE TEMP TABLE _recv_typed AS
    SELECT r.id AS ref_id, v.target_qname AS type_name
      FROM refs r
      JOIN _recv v ON v.ref_id = r.id
     WHERE r.resolved_symbol IS NULL
       AND r.receiver IS NOT NULL
       AND v.target_qname IS NOT NULL
       AND json_extract(r.meta, '$.external') IS NULL
       AND r.file_id IN (SELECT file_id FROM _target_files)
       -- Unless a class that DESCENDS from the receiver's type declares it.
       -- $this->_exec() inside WordPress's abstract ftp_base is implemented
       -- by ftp_sockets and ftp_pure, in sibling files of the same repository:
       -- the target is polymorphic, not absent, and calling that a dependency
       -- would be a false claim about where the code lives. Sixty-three sites
       -- on WordPress core, the largest group this pass touches. The ambiguous
       -- rung records the implementations as a candidate list, which is the
       -- honest answer to a call that genuinely has several.
       -- A call on the parent class never reaches a descendant.
       AND (v.kind = 'parent' OR NOT EXISTS (
         SELECT 1
           FROM _sym t
           JOIN _ancestors a ON a.ancestor = t.id
           JOIN scopes msc   ON msc.symbol_id = a.child
           JOIN _sym m       ON m.scope_id = msc.id AND m.name = r.name
          WHERE t.klass = 'type'
            AND (t.id = v.target_symbol OR t.qname = v.target_qname OR t.name = v.target_qname)
       ))
     GROUP BY r.id
  `);
  raw.exec(`CREATE UNIQUE INDEX _recv_typed_ref ON _recv_typed(ref_id)`);
  raw.exec(`
    UPDATE refs SET meta = json_set(meta, '$.external',
      (SELECT type_name FROM _recv_typed WHERE ref_id = refs.id))
     WHERE id IN (SELECT ref_id FROM _recv_typed)
  `);
  return count(raw, `SELECT count(*) c FROM _recv_typed`);
}

/**
 * A call on the runtime, or on a library every repository has.
 *
 * `Math.round( x * sizer )` in image-edit.js was reaching a `round : function`
 * written in an object literal 34 lines below it, because that was the only
 * `round` in the file and the same-file rung asks nothing else. `Math` is not in
 * the index and never will be, and the packs already say so: this is the same
 * vocabulary the blind-spot tiers are built from, used one step earlier to stop
 * a guess instead of to explain one afterwards.
 *
 * The *root* of the receiver decides it, so `$( root ).find()` and
 * `window.mejs.players[p].pause()` are recognised as `$` and `window` rather
 * than compared whole.
 *
 * A receiver with a stated type is left alone: JS_GLOBALS lists conventional
 * local names like `e` and `res`, and a repository that declares a class and
 * types a parameter with it has said something the vocabulary has not.
 */
export function markRuntimeReceivers(
  raw: Raw,
  globals: ReadonlyMap<string, ReadonlySet<string>> | undefined,
): number {
  if (!globals || globals.size === 0) return 0;

  raw.exec(`DROP TABLE IF EXISTS _global`);
  raw.exec(`CREATE TEMP TABLE _global (lang TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (lang, name))`);
  const insert = raw.prepare(`INSERT OR IGNORE INTO _global (lang, name) VALUES (?, ?)`);
  for (const [lang, names] of globals) for (const name of names) insert.run(lang, name);

  raw.exec(`DROP TABLE IF EXISTS _runtime`);
  raw.exec(`
    CREATE TEMP TABLE _runtime AS
    SELECT r.id AS ref_id, g.name AS global
      FROM refs r
      JOIN files f ON f.id = r.file_id
      JOIN _global g ON g.lang = f.lang
                    AND g.name = CASE
                      WHEN instr(r.receiver, '.') > 0 THEN substr(r.receiver, 1, instr(r.receiver, '.') - 1)
                      WHEN instr(r.receiver, '(') > 0 THEN substr(r.receiver, 1, instr(r.receiver, '(') - 1)
                      WHEN instr(r.receiver, '[') > 0 THEN substr(r.receiver, 1, instr(r.receiver, '[') - 1)
                      ELSE r.receiver
                    END
     WHERE r.resolved_symbol IS NULL
       AND r.receiver IS NOT NULL
       AND r.file_id IN (SELECT file_id FROM _target_files)
       AND json_extract(r.meta, '$.external') IS NULL
       AND r.id NOT IN (SELECT ref_id FROM _recv WHERE target_qname IS NOT NULL)
  `);
  raw.exec(`CREATE UNIQUE INDEX _runtime_ref ON _runtime(ref_id)`);
  raw.exec(`
    UPDATE refs SET meta = json_set(meta, '$.runtime',
      (SELECT global FROM _runtime WHERE ref_id = refs.id))
     WHERE id IN (SELECT ref_id FROM _runtime)
  `);
  return count(raw, `SELECT count(*) c FROM _runtime`);
}

/**
 * A call on a global that nothing in the repository assigns.
 *
 * `global $db; $db->prepare()` inside a class that declares its own `prepare`
 * was reaching that method on the same-file rung at 0.80: proximity is the
 * whole of that rung's evidence, and a global is by definition not something
 * the surrounding file defines. The global-unique rung is no better -- the one
 * `prepare` in the repository is a coincidence, not a statement about what the
 * runtime put in `$db`. Such a global is set up outside the code indexed here,
 * which is the runtime tier, so it is recorded there and left unresolved.
 *
 * A global the repository types -- a function that declares it global and
 * assigns a `new`, or a typed top-level assignment (see typeGlobals) -- never
 * reaches this pass: its receiver row carries the type, and the typed rungs
 * have already answered or declined it. A global the repository assigns
 * without a type it can read (`Plug::instance()`, `$this`, two classes that
 * disagree) is the repository's own object, so it keeps the name rungs as
 * before; only a global nothing here writes is taken off the ladder.
 *
 * Narrower than "every untyped receiver" on purpose. An untyped parameter or
 * local still takes the name rungs: refusing those for every receiver was
 * measured and rejected (see markTypedReceiverMisses). A global differs because
 * the scope it is read in is no evidence of what it holds.
 */
export function markUntypedGlobalReceivers(raw: Raw): number {
  raw.exec(`DROP TABLE IF EXISTS _untyped_global`);
  raw.exec(`
    CREATE TEMP TABLE _untyped_global AS
    SELECT r.id AS ref_id, v.name AS global
      FROM refs r
      JOIN _recv v     ON v.ref_id = r.id
      JOIN _filegrp fg ON fg.file_id = r.file_id
     WHERE r.resolved_symbol IS NULL
       AND r.receiver IS NOT NULL
       AND r.file_id IN (SELECT file_id FROM _target_files)
       AND v.kind = 'global' AND v.target_qname IS NULL
       AND json_extract(r.meta, '$.external') IS NULL
       AND json_extract(r.meta, '$.runtime') IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM _globaltype g
          WHERE g.name = v.name AND g.grp = fg.grp
            AND g.home IS (CASE WHEN fg.is_module = 1 THEN fg.file_id END)
       )
  `);
  raw.exec(`
    UPDATE refs SET meta = json_set(meta, '$.runtime',
      (SELECT global FROM _untyped_global WHERE ref_id = refs.id))
     WHERE id IN (SELECT ref_id FROM _untyped_global)
  `);
  return count(raw, `SELECT count(*) c FROM _untyped_global`);
}

/**
 * References to a name nothing in the index declares.
 *
 * There is a real difference between "no file here declares `speak`" and "seven
 * files declare `get` and we could not tell which one you meant". The first is
 * a library boundary the index was never asked to cross; the second is the
 * resolver falling short. Lumped together they were 11,166 unknowns on
 * WordPress core, and quoting that as the size of the gap overstates it by
 * roughly three times.
 *
 * Declared-ness is checked within the reference's interop group, so a name that
 * exists only in another language does not count as declared here -- the same
 * rule the resolution passes use.
 */
export function markUndeclared(raw: Raw): void {
  raw.exec(`
    UPDATE refs SET meta = json_set(meta, '$.undeclared', json('true'))
     WHERE resolved_symbol IS NULL
       AND file_id IN (SELECT file_id FROM _target_files)
       AND json_extract(meta, '$.external') IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM _sym s
           JOIN _filegrp fg ON fg.file_id = refs.file_id
          WHERE s.name = refs.name AND s.grp = fg.grp
       )
  `);
}
