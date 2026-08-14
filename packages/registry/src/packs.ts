import { Registry } from './index.ts';
import type { Pack } from './pack.ts';

/**
 * The one line adding a pack is allowed to touch outside `packs/`.
 *
 * M1 adds `packs/php`, M3 adds `packs/wordpress`, M6 adds `packs/js-ts` and
 * `packs/python`, M7 adds `packs/frappe`.
 */
const PACKS: readonly Pack[] = [
  // import phpPack from '../../../packs/php/src/index.ts';
];

export function buildRegistry(): Registry {
  return new Registry(PACKS);
}
