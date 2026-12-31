import type { GraphDb } from '@saguri/core';
import { Facts } from '../../support/src/facts.ts';
import { DottedPathResolver } from './dotted-path.ts';
export interface ClassContribution {
  path: string;
  app: string;
  doctype: string;
  override?: string;
  extensions: string[];
}

export function writeClassChains(
  db: GraphDb,
  contributions: ClassContribution[],
  appOrder?: readonly string[],
) {
  const facts = new Facts(db, 'frappe');
  const resolver = new DottedPathResolver(db);
  for (const doctype of [...new Set(contributions.map((item) => item.doctype))].sort()) {
    const parts = contributions
      .filter((item) => item.doctype === doctype)
      .sort((a, b) => a.path.localeCompare(b.path));
    const apps = [...new Set(parts.map((item) => item.app))];
    const orderKnown = apps.length <= 1 || (!!appOrder && apps.every((app) => appOrder.includes(app)));
    const ordered =
      orderKnown && appOrder
        ? parts.slice().sort((a, b) => appOrder.indexOf(a.app) - appOrder.indexOf(b.app))
        : parts;
    const overrides = ordered.filter((item) => item.override);
    const base = orderKnown ? overrides.at(-1)?.override : null;
    const controller = db.db
      .prepare(
        "SELECT s.id,s.qname FROM entities en JOIN symbols s ON s.id=en.defined_by WHERE en.framework='frappe' AND en.kind='doctype' AND en.name=?",
      )
      .get(doctype) as { id: string; qname: string } | null;
    const selectedBase = base
      ? resolver.resolve(base)
      : controller
        ? { id: controller.id, confidence: 1 }
        : null;
    const mixins = ordered.flatMap((item) => item.extensions).reverse();
    const chain = orderKnown
      ? [
          ...mixins.map((name) => ({ name, target: resolver.resolve(name) })),
          ...(selectedBase ? [{ name: base ?? controller!.qname, target: selectedBase }] : []),
        ]
      : null;
    const unresolved = chain?.some((item) => !item.target || item.target.confidence < 0.5) ?? true;
    const node = facts.entity('class_chain', doctype, null, {
      doctype,
      contributions: parts,
      order_known: orderKnown,
      effective_chain:
        chain?.map((item) => ({
          name: item.name,
          id: item.target?.id ?? null,
          confidence: item.target?.confidence ?? 0,
        })) ?? null,
      unresolved,
      condition: 'only indexed installed apps; hook order follows installed-app order',
    });
    for (const part of parts)
      for (const name of [part.override, ...part.extensions].filter(
        (value): value is string => typeof value === 'string',
      )) {
        const target = resolver.resolve(name);
        if (target && target.confidence >= 0.5)
          facts.edge(node, target.id, 'extends', orderKnown ? target.confidence : 0.25, {
            app: part.app,
            path: part.path,
            condition: orderKnown ? 'app is installed' : 'candidate; installed-app order unknown',
          });
      }
    if (!orderKnown)
      facts.notes.push(`${doctype}: installed-app order unknown; effective class chain unresolved`);
  }
  return { entities: facts.entities, edges: facts.edges, notes: facts.notes };
}
