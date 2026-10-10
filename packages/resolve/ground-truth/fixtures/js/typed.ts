import { slugify } from './lib/util.js';

/**
 * TypeScript reaching symbols declared in JavaScript.
 *
 * The languages are separate adapters with separate grammars, so these only
 * resolve if they share an interop group. A strict same-language rule would
 * break both -- which is why the group comes from pack membership.
 */
export function toSlug(value: string): string {
  return slugify(value);
}

export function start(view: any): void {
  // An untyped receiver gives no evidence for the class in another module.
  // A unique method name alone must stay below the trusted threshold.
  view.run();
}
