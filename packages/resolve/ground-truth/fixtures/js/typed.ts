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
  // Untyped receiver, so this falls all the way to the globally-unique rung
  // and crosses .ts -> .js to get there.
  view.run();
}
