import { Registry } from './index.ts';
import type { Pack } from './pack.ts';

/**
 * The one line adding a pack is allowed to touch outside `packs/`.
 *
 * M1 adds `packs/php`, M3 adds `packs/wordpress`, M6 adds `packs/js-ts` and
 * `packs/python`, M7 adds `packs/frappe`.
 */
import php from '@saguri/pack-php';
import jsTs from '@saguri/pack-js-ts';
import python from '@saguri/pack-python';
import wordpress from '@saguri/pack-wordpress';
import frappe from '@saguri/pack-frappe';
import config from '@saguri/pack-config';

const PACKS: readonly Pack[] = [php, jsTs, python, wordpress, frappe, config];

export function buildRegistry(): Registry {
  return new Registry(PACKS);
}
