import type { Provenance, ProvenanceRule } from '@saguri/registry';

/**
 * Which code in the tree is not this repository's own.
 *
 * A WordPress plugin ships jQuery, d3 and Swiper under `assets/src/libs/`; a
 * Composer project ships everything under `vendor/`; WordPress core itself
 * vendors SimplePie, Requests, PHPMailer and sodium_compat inside `wp-includes`.
 * All of it is source, all of it indexes, and none of it is the code anyone asked
 * about -- so "who calls this" needs to know which side of the line an answer
 * came from.
 *
 * The generic rules live here because they are about packaging conventions rather
 * than about any framework. Framework-specific ones come from the packs, which is
 * the only place that can know `wp-includes/blocks` is WordPress's own and
 * `wp-includes/Requests` is not.
 *
 * Later rules win, so a caller may state a broad rule and then its exceptions.
 */
const GENERIC: readonly ProvenanceRule[] = [
  // Installed dependencies. Never walked by discovery either, so these are
  // belt-and-braces: what matters in practice are the rules below, for libraries
  // committed *outside* an installer's directory -- which is where every
  // WordPress plugin puts jQuery and where WordPress core puts SimplePie.
  { pattern: '**/vendor/**', provenance: 'third_party', why: 'Composer installs here' },
  { pattern: '**/node_modules/**', provenance: 'third_party', why: 'npm installs here' },
  { pattern: '**/bower_components/**', provenance: 'third_party', why: 'Bower installed here' },
  { pattern: '**/third-party/**', provenance: 'third_party' },
  { pattern: '**/third_party/**', provenance: 'third_party' },
  { pattern: '**/3rdparty/**', provenance: 'third_party' },
  { pattern: '**/site-packages/**', provenance: 'third_party', why: 'pip installs here' },
  // Directory names that are a convention for "someone else wrote this". `lib`
  // is deliberately absent: it is just as often a project's own code.
  { pattern: '**/libs/**', provenance: 'third_party' },
  { pattern: '**/external/**', provenance: 'third_party' },
];

export type { Provenance } from '@saguri/registry';

/**
 * A classifier for one repository.
 *
 * Compiled once per index rather than per file: the pattern list is small, but
 * the file list is not.
 */
export function provenanceClassifier(
  packRules: readonly ProvenanceRule[] = [],
): (path: string) => Provenance {
  const rules = [...GENERIC, ...packRules].map((rule) => ({
    test: globToRegExp(rule.pattern),
    provenance: rule.provenance,
  }));

  return (path: string): Provenance => {
    let answer: Provenance = 'first_party';
    // Last match wins, so an exception written after a broad rule overrides it.
    for (const rule of rules) if (rule.test.test(path)) answer = rule.provenance;
    return answer;
  };
}

/** `*` within a segment, `**` across them -- the same shape fileReaders use. */
function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = escaped
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.*/)?')
    .replace(/\u0001/g, '.*');
  return new RegExp(`^${body}$`);
}
