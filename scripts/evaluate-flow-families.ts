import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GraphDb } from '@saguri/core';

export interface FlowLabel {
  id: string;
  family: string | null;
}
/** Pairwise precision/recall on reviewed flows only; undefined ratios stay null. */
export function evaluateLabels(labels: readonly FlowLabel[], predicted: ReadonlyMap<string, string>) {
  const reviewed = labels.filter(
    (flow): flow is FlowLabel & { family: string } => typeof flow.family === 'string' && !!flow.family.trim(),
  );
  if (new Set(labels.map((flow) => flow.id)).size !== labels.length)
    throw new Error('duplicate flow IDs in labels');
  if (reviewed.length !== labels.length || reviewed.length < 2)
    throw new Error('label every sampled flow, with at least two flows, before evaluation');
  let truePositive = 0,
    falsePositive = 0,
    falseNegative = 0,
    trueNegative = 0;
  for (let i = 0; i < reviewed.length; i++)
    for (let j = i + 1; j < reviewed.length; j++) {
      const a = reviewed[i]!,
        b = reviewed[j]!,
        actual = a.family === b.family;
      const same = predicted.has(a.id) && predicted.has(b.id) && predicted.get(a.id) === predicted.get(b.id);
      if (same && actual) truePositive++;
      else if (same) falsePositive++;
      else if (actual) falseNegative++;
      else trueNegative++;
    }
  const precision = truePositive + falsePositive ? truePositive / (truePositive + falsePositive) : null;
  const recall = truePositive + falseNegative ? truePositive / (truePositive + falseNegative) : null;
  return {
    reviewed_flows: reviewed.length,
    unclustered_flows: reviewed.filter((flow) => !predicted.has(flow.id)).length,
    true_positive: truePositive,
    false_positive: falsePositive,
    false_negative: falseNegative,
    true_negative: trueNegative,
    precision,
    recall,
    f1:
      precision === null || recall === null
        ? null
        : precision + recall
          ? (2 * precision * recall) / (precision + recall)
          : 0,
  };
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function graphHash(db: GraphDb) {
  // Clusters are excluded so baseline and changed algorithms use the same labels.
  return digest([
    db.db.prepare('SELECT * FROM flows ORDER BY id').all(),
    db.db.prepare('SELECT * FROM flow_steps ORDER BY flow_id,node_id').all(),
    db.db.prepare('SELECT id,content_hash,file_id,kind FROM symbols ORDER BY id').all(),
    db.db.prepare('SELECT id,path,provenance FROM files ORDER BY id').all(),
    db.db.prepare('SELECT * FROM entities ORDER BY id').all(),
    db.db.prepare('SELECT * FROM edges ORDER BY src,dst,type').all(),
    db.db.prepare('SELECT * FROM control_kinds ORDER BY kind').all(),
  ]);
}
function main() {
  const [command, root, path, countText = '50'] = process.argv.slice(2);
  if (!root || !path || !['prepare', 'evaluate'].includes(command ?? ''))
    throw new Error(
      'Usage: node scripts/evaluate-flow-families.ts prepare|evaluate <repo> <labels.json> [sample-count=50]',
    );
  const db = GraphDb.open({ root, readonly: true });
  try {
    if (db.getMeta('clusters_stale') === 'true')
      throw new Error('clusters are stale; index the repository before evaluation');
    if (command === 'prepare') {
      const count = Number(countText);
      if (!Number.isSafeInteger(count) || count < 2)
        throw new Error('sample-count must be an integer of at least two');
      const flows = db.db
        .prepare(
          "SELECT f.id,f.entry_id,f.entry_kind,f.fingerprint,s.qname,fi.path FROM flows f JOIN symbols s ON s.id=f.entry_id JOIN files fi ON fi.id=s.file_id WHERE EXISTS(SELECT 1 FROM flow_steps fs JOIN symbols st ON st.id=fs.node_id JOIN files sf ON sf.id=st.file_id WHERE fs.flow_id=f.id AND sf.provenance='first_party' AND st.kind NOT IN ('file','namespace')) ORDER BY f.id",
        )
        .all() as {
        id: string;
        entry_id: string;
        entry_kind: string;
        fingerprint: string;
        qname: string;
        path: string;
      }[];
      // Reproducible uniform hash sample, independent of predicted families.
      const selected = flows
        .sort((a, b) => digest(a.id).localeCompare(digest(b.id)))
        .slice(0, count)
        .sort((a, b) => a.id.localeCompare(b.id));
      const steps = db.db.prepare(
        "SELECT s.id,s.qname,fi.path,fs.depth FROM flow_steps fs JOIN symbols s ON s.id=fs.node_id JOIN files fi ON fi.id=s.file_id WHERE fs.flow_id=? AND fi.provenance='first_party' ORDER BY fs.depth,s.id",
      );
      const effects = db.db.prepare(
        "SELECT DISTINCT e.type,en.kind,en.name FROM flow_steps fs JOIN edges e ON e.src=fs.node_id JOIN entities en ON en.id=e.dst WHERE fs.flow_id=? AND e.confidence>=0.5 AND (e.type LIKE '%:writes' OR e.type LIKE '%:fires' OR e.type LIKE '%:calls_api') ORDER BY e.type,en.kind,en.name",
      );
      const labels = {
        version: 1,
        graph_hash: graphHash(db),
        sampling: 'uniform deterministic hash of flow ID',
        eligible_flows: flows.length,
        instructions:
          'Read the source and assign each flow a family string. Use the same string for a real family, and a unique string for each singleton. Do not infer labels from the predicted clusters. All sampled flows must be labelled.',
        flows: selected.map((flow) => ({
          ...flow,
          family: null,
          notes: '',
          steps: steps.all(flow.id),
          effects: effects.all(flow.id),
        })),
      };
      writeFileSync(path, JSON.stringify(labels, null, 2) + '\n', { flag: 'wx' });
      process.stdout.write(`Prepared ${selected.length} flows in ${resolve(path)}\n`);
    } else {
      const labels = JSON.parse(readFileSync(path, 'utf8')) as {
        version: number;
        graph_hash: string;
        flows: FlowLabel[];
      };
      if (labels.version !== 1 || labels.graph_hash !== graphHash(db))
        throw new Error(
          'labels describe a different graph snapshot; use the original graph or prepare and review new labels',
        );
      const predicted = new Map<string, string>();
      for (const row of db.db
        .prepare(
          "SELECT cf.flow_id,cf.cluster_id FROM cluster_flows cf JOIN clusters c ON c.id=cf.cluster_id WHERE c.kind='family' ORDER BY cf.flow_id",
        )
        .all() as { flow_id: string; cluster_id: string }[]) {
        if (predicted.has(row.flow_id)) throw new Error(`flow ${row.flow_id} appears in multiple families`);
        predicted.set(row.flow_id, row.cluster_id);
      }
      process.stdout.write(
        JSON.stringify(
          { graph_hash: labels.graph_hash, ...evaluateLabels(labels.flows, predicted) },
          null,
          2,
        ) + '\n',
      );
    }
  } finally {
    db.close();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
