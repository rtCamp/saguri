import { Registry } from './index.ts';
import type { Pack } from './pack.ts';

/**
 * The one line adding a pack is allowed to touch outside `packs/`.
 *
 * M1 adds `packs/php`, M3 adds `packs/wordpress`, M6 adds `packs/js-ts` and
 * `packs/python`, M7 adds `packs/frappe`.
 */
import php from '@codegraph/pack-php';
import jsTs from '@codegraph/pack-js-ts';
import python from '@codegraph/pack-python';
import wordpress from '@codegraph/pack-wordpress';
import frappe from '@codegraph/pack-frappe';

const PACKS: readonly Pack[] = [php, jsTs, python, wordpress, frappe];

export function buildRegistry(): Registry {
  return new Registry(PACKS);
}
