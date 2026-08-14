import type { Node } from './types.ts';

/** Helpers shared by every language pack. Kept free of language specifics --
 *  anything that knows about a grammar belongs in a pack. */

export function field(node: Node, name: string): Node | null {
  return node.childForFieldName(name);
}

export function fieldText(node: Node, name: string): string | null {
  return node.childForFieldName(name)?.text ?? null;
}

export function namedChildrenOfType(node: Node, type: string): Node[] {
  return node.namedChildren.filter((c) => c.type === type);
}

export function firstOfType(node: Node, ...types: readonly string[]): Node | null {
  for (const child of node.namedChildren) if (types.includes(child.type)) return child;
  return null;
}

/** Depth-first walk over named nodes. Returning `false` from `visit` skips the
 *  subtree, which matters on large files. */
export function walk(node: Node, visit: (node: Node) => boolean | void): void {
  const stack: Node[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visit(current) === false) continue;
    const children = current.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
}

export interface Position {
  lineStart: number;
  lineEnd: number;
  colStart: number;
  colEnd: number;
  offStart: number;
  offEnd: number;
}

/** Lines are 1-based, columns 0-based, offsets are UTF-16 code units with an
 *  inclusive start and exclusive end -- matching the schema exactly so a
 *  consumer never has to guess a convention. */
export function positionOf(node: Node): Position {
  return {
    lineStart: node.startPosition.row + 1,
    lineEnd: node.endPosition.row + 1,
    colStart: node.startPosition.column,
    colEnd: node.endPosition.column,
    offStart: node.startIndex,
    offEnd: node.endIndex,
  };
}

/** Bodies at or below this many characters are stored inline, so an agent can
 *  read a small function straight out of a query result. Prototype's README
 *  advertises this; its indexer never implemented it. */
export const INLINE_SOURCE_LIMIT = 1500;

export function inlineSourceOf(node: Node, source: string): string | undefined {
  const length = node.endIndex - node.startIndex;
  if (length > INLINE_SOURCE_LIMIT) return undefined;
  return source.slice(node.startIndex, node.endIndex);
}

/**
 * A doc comment immediately preceding a declaration, or undefined.
 *
 * Deliberately conservative: only a real comment block that ends on the line
 * before the declaration counts. Nothing is ever synthesised from kind, path,
 * or relationships -- that material is already in the graph, and restating it
 * in prose costs an agent tokens for no information.
 */
export function docCommentAbove(
  node: Node,
  source: string,
  commentTypes: readonly string[],
): string | undefined {
  let sibling: Node | null = null;
  const parent = node.parent;
  if (!parent) return undefined;

  const siblings = parent.namedChildren;
  const index = siblings.findIndex((s) => s.startIndex === node.startIndex && s.type === node.type);
  for (let i = index - 1; i >= 0; i--) {
    const candidate = siblings[i]!;
    if (commentTypes.includes(candidate.type)) {
      sibling = candidate;
      break;
    }
    // Modifiers and attributes may sit between the comment and the declaration.
    if (candidate.endIndex < node.startIndex && candidate.text.trim().length > 0) {
      if (/^(#\[|abstract|final|public|private|protected|static|readonly|@)/.test(candidate.text)) continue;
      break;
    }
  }
  if (!sibling) return undefined;

  const between = source.slice(sibling.endIndex, node.startIndex);
  // Must be adjacent: at most one newline of separation.
  if ((between.match(/\n/g)?.length ?? 0) > 1) return undefined;

  return cleanDocComment(sibling.text);
}

export function cleanDocComment(raw: string): string | undefined {
  const cleaned = raw
    .replace(/^\/\*\*?/, '')
    .replace(/\*\/$/, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, '').replace(/^\s*(\/\/|#)\s?/, '').trimEnd())
    .join('\n')
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}
