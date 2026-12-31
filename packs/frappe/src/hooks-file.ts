import { type FileParser, field, type Node } from '@saguri/parse';

/**
 * Module-level assignments in hooks.py, as plain JSON.
 *
 * Parsed with the Python grammar rather than by regex: these are nested
 * structures with comments interleaved, and a regex would quietly mis-read them.
 */
export function parseModuleAssignments(
  parser: FileParser,
  path: string,
  source: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  parser.withTree({ path, source, languageId: 'python' }, (root) => {
    collect(root, out);
  });
  return out;
}

function collect(root: Node, out: Record<string, unknown>): void {
  for (const statement of root.namedChildren) {
    if (statement.type !== 'expression_statement') continue;
    const assignment = statement.namedChildren[0];
    if (assignment?.type !== 'assignment') continue;

    const left = field(assignment, 'left');
    const right = field(assignment, 'right');
    if (!left || !right || left.type !== 'identifier') continue;

    const value = literalOf(right);
    if (value !== null) out[left.text] = value;
  }
}

/** Two dict entries for one key (a tuple key and a plain one): handlers from both. */
function mergeLiteral(before: unknown, after: unknown): unknown {
  if (before === undefined) return after;
  const isDict = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isDict(before) || !isDict(after)) return after;
  const out: Record<string, unknown> = { ...before };
  for (const [k, v] of Object.entries(after)) {
    const old = out[k];
    out[k] =
      old === undefined
        ? v
        : isDict(old) && isDict(v)
          ? mergeLiteral(old, v)
          : [...(Array.isArray(old) ? old : [old]), ...(Array.isArray(v) ? v : [v])];
  }
  return out;
}

/** Convert a Python literal node to JSON, or null if it is not literal. */
function literalOf(node: Node): unknown {
  switch (node.type) {
    case 'dictionary': {
      const out: Record<string, unknown> = {};
      for (const pair of node.namedChildren) {
        if (pair.type !== 'pair') continue;
        const key = field(pair, 'key');
        const value = field(pair, 'value');
        if (!key || !value) continue;
        // A tuple key applies the value to each name in it:
        // doc_events = { ("Has Role", "DocShare"): { "validate": ... } }.
        const names =
          key.type === 'tuple'
            ? key.namedChildren.map(stringValue).filter((k): k is string => k !== null)
            : [stringValue(key)].filter((k): k is string => k !== null);
        const literal = literalOf(value);
        for (const name of names) out[name] = mergeLiteral(out[name], literal);
      }
      return out;
    }
    case 'list':
    case 'tuple':
      return node.namedChildren.map((c) => literalOf(c)).filter((v) => v !== null);
    case 'string':
      return stringValue(node);
    case 'integer':
      return Number(node.text);
    case 'true':
      return true;
    case 'false':
      return false;
    default:
      return null;
  }
}

function stringValue(node: Node): string | null {
  if (node.type !== 'string') return null;
  // An interpolated string has no single static value.
  if (node.namedChildren.some((c) => c.type === 'interpolation')) return null;
  return node.namedChildren.find((c) => c.type === 'string_content')?.text ?? '';
}
