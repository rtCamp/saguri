import { literal, type Call, type Facts } from '../../support/src/facts.ts';
import { bodyOf } from '../../support/src/php-source.ts';
import { namedInPart } from './callbacks.ts';

/** Methods WooCommerce's data objects (orders, products, items, customers, coupons) share. */
const OBJECT_META: Record<string, 'reads' | 'writes'> = {
  get_meta: 'reads', meta_exists: 'reads', add_meta_data: 'writes', update_meta_data: 'writes', delete_meta_data: 'writes',
};
export const OBJECT_META_CALLS = Object.keys(OBJECT_META);

const DATA_OBJECT = /(?:order|product|item|customer|coupon|subscription|refund|variation)s?$/i;

/** Links `$order->get_meta( '_gift_note' )` and its siblings to the meta key they use. */
export function linkObjectMeta(call: Call, facts: Facts, root: string): void {
  const key = literal(call.args[0]);
  if (!call.receiver || !isDataObject(call, facts, root)) return;
  if (!key) return namedInPart(call, call.args[0], 'meta', OBJECT_META[call.name]!, facts, root);
  facts.edge(call.owner, facts.entity('meta', key), OBJECT_META[call.name]!, 0.9, { path: call.path, line: call.line });
}

/**
 * Whether a call is on a WooCommerce object. Its class says so when it is
 * known. Otherwise the three `*_meta_data` names are WooCommerce's own, and
 * `get_meta`, which many classes have, needs a receiver that is named like
 * one or comes from a `wc_get_*` function.
 */
function isDataObject(call: Call, facts: Facts, root: string): boolean {
  const raw = facts.db.db, receiver = call.receiver!;
  const declared = raw.prepare("SELECT s.qname FROM refs r JOIN symbols s ON s.id = r.resolved_symbol WHERE r.id = ? AND r.confidence >= 0.5").get(call.id) as { qname: string } | undefined;
  if (declared) return /(?:^|\\)WC_\w*::/.test(declared.qname);
  if (typeof call.meta.external === 'string') return isWooClass(call.meta.external, facts);
  if (call.name.endsWith('_meta_data')) return true;
  if (DATA_OBJECT.test(receiver) || /\bwc_get_\w+\s*\(/.test(receiver)) return true;
  return /^\$\w+$/.test(receiver) && receiver !== '$this' && new RegExp(`\\${receiver}\\s*=\\s*(?:\\\\?wc_get_\\w+\\s*\\(|new\\s+\\\\?WC_)`).test(bodyOf(raw, root, call.owner) ?? '');
}

/** `WC_Order`, or a class in the index that extends one. */
function isWooClass(name: string, facts: Facts): boolean {
  const seen = new Set<string>();
  for (let current: string | undefined = name.replace(/^\\/, ''); current && !seen.has(current);) {
    if (/(?:^|\\)WC_\w+$/.test(current)) return true;
    seen.add(current);
    current = (facts.db.db.prepare(`SELECT COALESCE(p.qname, r.name) AS parent FROM symbols c JOIN scopes sc ON sc.symbol_id = c.id JOIN refs r ON r.scope_id = sc.id AND r.role = 'extends'
      LEFT JOIN symbols p ON p.id = r.resolved_symbol WHERE c.qname = ? AND c.kind = 'class' LIMIT 1`).get(current) as { parent: string } | undefined)?.parent;
  }
  return false;
}
