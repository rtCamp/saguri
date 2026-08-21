import type {
  ExtractInput,
  ExtractResult,
  ExtractedBinding,
  ExtractedImport,
  ExtractedRef,
  ExtractedScope,
  ExtractedSymbol,
  Node,
} from '@saguri/parse';
import { docCommentAbove, field, fieldText, inlineSourceOf, positionOf } from '@saguri/parse';

import type { ScopeKind } from '@saguri/core';

/**
 * JavaScript and TypeScript extraction.
 *
 * One extractor for .js/.jsx/.ts/.tsx: the grammars differ but the node types
 * used here are shared, and the TypeScript-only ones simply never appear in a
 * JavaScript tree.
 *
 * Qualified names stay unprefixed (`Base.go`, not `src/a.ts:Base.go`) so a
 * cross-file import resolves by name through its binding. Symbol *ids* already
 * include the file, so two modules declaring `handler` remain distinct symbols.
 */

const COMMENT_TYPES = ['comment'] as const;

const CLASS_LIKE: Record<string, string> = {
  class_declaration: 'class',
  abstract_class_declaration: 'class',
  class: 'class',
  interface_declaration: 'interface',
  type_alias_declaration: 'interface',
  enum_declaration: 'class',
};

class Context {
  readonly scopes: ExtractedScope[] = [];
  readonly symbols: ExtractedSymbol[] = [];
  readonly bindings: ExtractedBinding[] = [];
  readonly refs: ExtractedRef[] = [];
  readonly imports: ExtractedImport[] = [];
  readonly stack: number[] = [];
  container: string | null = null;
  anonymousCount = 0;
  #next = 0;

  get scope(): number | null {
    return this.stack.at(-1) ?? null;
  }

  openScope(kind: ScopeKind, name: string | null, node: Node): number {
    const localId = this.#next++;
    const pos = positionOf(node);
    this.scopes.push({
      localId, parentLocalId: this.scope, kind, name,
      lineStart: pos.lineStart, lineEnd: pos.lineEnd,
      offStart: pos.offStart, offEnd: pos.offEnd,
    });
    this.stack.push(localId);
    return localId;
  }

  closeScope(): void {
    this.stack.pop();
  }
}

function qualify(container: string | null, name: string): string {
  return container ? `${container}.${name}` : name;
}

export function extractJsTs(input: ExtractInput): ExtractResult {
  const ctx = new Context();
  const fileScope = ctx.openScope('file', input.path, input.root);
  ctx.symbols.push({
    scopeLocalId: null,
    kind: 'file',
    name: input.path.split('/').pop() ?? input.path,
    qname: input.path,
    opensScopeLocalId: fileScope,
    ...positionOf(input.root),
  });

  visitChildren(input.root, ctx, input);
  ctx.closeScope();

  return {
    scopes: ctx.scopes, symbols: ctx.symbols, bindings: ctx.bindings,
    refs: ctx.refs, imports: ctx.imports,
  };
}

function visitChildren(node: Node, ctx: Context, input: ExtractInput): void {
  for (const child of node.namedChildren) visit(child, ctx, input);
}

function visit(node: Node, ctx: Context, input: ExtractInput): void {
  switch (node.type) {
    case 'import_statement':
      visitImport(node, ctx);
      break;
    case 'class_declaration':
    case 'abstract_class_declaration':
    case 'interface_declaration':
    case 'enum_declaration':
    case 'type_alias_declaration':
      return visitClassLike(node, ctx, input);
    case 'function_declaration':
    case 'generator_function_declaration':
    case 'method_definition':
    case 'method_signature':
      return visitCallable(node, ctx, input);
    case 'variable_declarator':
      visitVariable(node, ctx, input);
      break;
    case 'public_field_definition':
    case 'property_signature':
      visitField(node, ctx, input);
      break;
    case 'arrow_function':
    case 'function_expression':
    case 'function':
      return visitAnonymous(node, ctx, input);
    case 'call_expression':
      visitCall(node, ctx);
      break;
    case 'new_expression':
      visitNew(node, ctx);
      break;
    default:
      break;
  }
  visitChildren(node, ctx, input);
}

function visitImport(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;

  const sourceNode = node.namedChildren.find((c) => c.type === 'string');
  const specifier = sourceNode?.namedChildren.find((c) => c.type === 'string_fragment')?.text ?? null;
  if (specifier) {
    ctx.imports.push({ specifier, scopeLocalId: scope, line: positionOf(node).lineStart, kind: 'import' });
  }

  const from = specifier ? { sourceModule: specifier } : {};

  const clause = node.namedChildren.find((c) => c.type === 'import_clause');
  if (!clause) return;

  for (const child of clause.namedChildren) {
    if (child.type === 'identifier') {
      // Default import: `import Foo from './foo'`.
      ctx.bindings.push({ scopeLocalId: scope, localName: child.text, targetQname: child.text, kind: 'import', ...from });
    } else if (child.type === 'namespace_import') {
      const alias = child.namedChildren.find((c) => c.type === 'identifier');
      if (alias) ctx.bindings.push({ scopeLocalId: scope, localName: alias.text, targetQname: null, kind: 'import', ...from });
    } else if (child.type === 'named_imports') {
      for (const spec of child.namedChildren) {
        if (spec.type !== 'import_specifier') continue;
        const name = fieldText(spec, 'name');
        const alias = fieldText(spec, 'alias');
        if (!name) continue;
        ctx.bindings.push({
          scopeLocalId: scope,
          localName: alias ?? name,
          targetQname: name,
          kind: 'import',
          ...from,
        });
      }
    }
  }
}

function visitClassLike(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  if (!name) return;

  const outer = ctx.scope;
  const pos = positionOf(node);
  const previous = ctx.container;
  ctx.container = qualify(null, name);

  const opened = ctx.openScope('class', name, node);
  ctx.symbols.push({
    scopeLocalId: outer,
    kind: CLASS_LIKE[node.type] ?? 'class',
    name,
    qname: name,
    opensScopeLocalId: opened,
    ...pos,
    ...docOf(node, input),
    ...signatureOf(node, input),
  });

  // `this` inside the body refers to this class.
  ctx.bindings.push({ scopeLocalId: opened, localName: 'this', targetQname: name, kind: 'self' });

  for (const heritage of node.namedChildren) {
    if (heritage.type !== 'class_heritage') continue;
    for (const clause of heritage.namedChildren) {
      const role = clause.type === 'implements_clause' ? 'implements' : 'extends';
      for (const target of clause.namedChildren) {
        if (!['identifier', 'type_identifier', 'member_expression'].includes(target.type)) continue;
        const p = positionOf(target);
        ctx.refs.push({
          scopeLocalId: ctx.scope, name: target.text.split('.').pop()!, receiver: null,
          role, line: p.lineStart, col: p.colStart, off: p.offStart,
        });
      }
    }
  }

  visitChildren(node, ctx, input);
  ctx.closeScope();
  ctx.container = previous;
}

function visitCallable(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  if (!name) return;

  const isMethod = node.type === 'method_definition' || node.type === 'method_signature';
  const qname = isMethod && ctx.container ? `${ctx.container}.${name}` : name;
  const outer = ctx.scope;
  const pos = positionOf(node);

  const opened = ctx.openScope('function', name, node);
  ctx.symbols.push({
    scopeLocalId: outer,
    kind: isMethod ? 'method' : 'function',
    name, qname,
    opensScopeLocalId: opened,
    ...pos,
    ...docOf(node, input),
    ...signatureOf(node, input),
    ...inlineOf(node, input),
    meta: arityOf(node),
  });

  bindParameters(node, ctx);
  visitChildren(node, ctx, input);
  ctx.closeScope();
}

function visitAnonymous(node: Node, ctx: Context, input: ExtractInput): void {
  // Named by its declarator when there is one: `const handler = () => {}`.
  const parent = node.parent;
  if (parent?.type === 'variable_declarator') {
    visitChildren(node, ctx, input);
    return;
  }

  const ordinal = ctx.anonymousCount++;
  const outer = ctx.scope;
  const opened = ctx.openScope('function', null, node);
  ctx.symbols.push({
    scopeLocalId: outer,
    kind: 'function',
    name: '{closure}',
    // Path-qualified: a closure has no name, so without it the Nth closure of
    // every file collides on one symbol id.
    qname: `${input.path}:{closure#${ordinal}}`,
    discriminator: String(ordinal),
    opensScopeLocalId: opened,
    ...positionOf(node),
    ...inlineOf(node, input),
    meta: { anonymous: true, ...arityOf(node) },
  });

  bindParameters(node, ctx);
  visitChildren(node, ctx, input);
  ctx.closeScope();
}

function visitVariable(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  const value = field(node, 'value');
  if (!name) return;

  const isCallable = value && ['arrow_function', 'function_expression', 'function'].includes(value.type);
  const outer = ctx.scope;
  const pos = positionOf(node);

  if (isCallable) {
    const opened = ctx.openScope('function', name, value);
    ctx.symbols.push({
      scopeLocalId: outer, kind: 'function', name, qname: qualify(ctx.container, name),
      opensScopeLocalId: opened, ...pos,
      ...docOf(node.parent ?? node, input), ...inlineOf(node, input),
      meta: arityOf(value),
    });
    bindParameters(value, ctx);
    visitChildren(value, ctx, input);
    ctx.closeScope();
    return;
  }

  ctx.symbols.push({
    scopeLocalId: outer, kind: 'variable', name, qname: qualify(ctx.container, name), ...pos,
  });
  if (value) visitChildren(value, ctx, input);
}

function visitField(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  if (!name) return;
  ctx.symbols.push({
    scopeLocalId: ctx.scope,
    kind: 'property',
    name,
    qname: qualify(ctx.container, name),
    ...positionOf(node),
    ...docOf(node, input),
  });
}

/**
 * Type annotations that name no declaration.
 *
 * `view: any` is not a receiver type, it is the absence of one, and the two must
 * not be confused: a binding that names a type the index cannot find is treated
 * as pointing outside the index, which would take `view.run()` off the name
 * rungs it legitimately needs. Primitives are here for the same reason -- a
 * `string` has no members this index could ever hold.
 *
 * `Promise` and `Array` are deliberately absent. They are nominal, they really
 * are not in the index, and a call on one really should abstain.
 */
const NON_NOMINAL_TYPES = new Set([
  'any', 'unknown', 'never', 'void', 'undefined', 'null',
  'string', 'number', 'boolean', 'bigint', 'symbol', 'object', 'this',
]);

/**
 * How many arguments this declaration can be called with.
 *
 * `min` is 0 for every JavaScript function, and that is the language, not
 * laziness: a parameter left off is `undefined`, never an error, so "too few
 * arguments" says nothing about whether this is the function being called. Only
 * the upper bound is evidence -- and a rest parameter, or a body that reads
 * `arguments`, removes it.
 */
function arityOf(node: Node): { arity: { min: number; max: number | null } } | Record<string, never> {
  const params = field(node, 'parameters')
    ?? node.namedChildren.find((c) => c.type === 'formal_parameters');
  // `x => x` has a single bare identifier where the parameter list would be.
  if (!params) {
    const bare = field(node, 'parameter');
    return bare ? { arity: { min: 0, max: 1 } } : {};
  }

  let max: number | null = 0;
  for (const param of params.namedChildren) {
    if (param.type === 'comment') continue;
    if (param.type === 'rest_pattern' || param.namedChildren.some((c) => c.type === 'rest_pattern')) {
      max = null;
      continue;
    }
    if (max !== null) max += 1;
  }

  const body = field(node, 'body');
  if (body && /\barguments\b/.test(body.text)) max = null;

  return { arity: { min: 0, max } };
}

function bindParameters(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;
  const params = field(node, 'parameters')
    ?? node.namedChildren.find((c) => c.type === 'formal_parameters');
  if (!params) return;

  for (const param of params.namedChildren) {
    const pattern = field(param, 'pattern') ?? param.namedChildren.find((c) => c.type === 'identifier') ?? param;
    if (pattern.type !== 'identifier') continue;
    const typeNode = field(param, 'type');
    const typeName = typeNode
      ? typeNode.namedChildren[0]?.text ?? typeNode.text.replace(/^:\s*/, '')
      : null;
    ctx.bindings.push({
      scopeLocalId: scope,
      localName: pattern.text,
      targetQname:
        typeName && /^[A-Za-z_$][\w$]*$/.test(typeName) && !NON_NOMINAL_TYPES.has(typeName)
          ? typeName
          : null,
      kind: 'param',
    });
  }
}

function visitCall(node: Node, ctx: Context): void {
  const target = field(node, 'function');
  if (!target) return;

  if (target.type === 'identifier') {
    push(ctx, target, target.text, null, 'call');
  } else if (target.type === 'member_expression') {
    const property = field(target, 'property');
    const object = field(target, 'object');
    if (property) push(ctx, property, property.text, object?.text ?? null, 'call');
  }
  // Anything else (`(await x)()`, computed access) is dynamic; recording a
  // guess would be a false edge.
}

function visitNew(node: Node, ctx: Context): void {
  const target = field(node, 'constructor') ?? node.namedChildren[0];
  if (!target) return;
  if (target.type === 'identifier') push(ctx, target, target.text, null, 'new');
  else if (target.type === 'member_expression') {
    const property = field(target, 'property');
    if (property) push(ctx, property, property.text, null, 'new');
  }
}

function push(ctx: Context, node: Node, name: string, receiver: string | null, role: 'call' | 'new'): void {
  const pos = positionOf(node);
  ctx.refs.push({
    scopeLocalId: ctx.scope, name, receiver, role,
    line: pos.lineStart, col: pos.colStart, off: pos.offStart,
    ...argumentMeta(node.parent),
  });
}

/** Literal call arguments, so framework passes need no AST. */
function argumentMeta(call: Node | null): { meta: Record<string, unknown> } | Record<string, never> {
  if (!call) return {};
  const args = call.namedChildren.find((c) => c.type === 'arguments');
  if (!args) return {};

  // The count is evidence even when no argument is a literal. A spread makes it
  // unknown, and an unknown count must filter nothing, so it goes unrecorded.
  const spread = args.namedChildren.some((a) => a.type === 'spread_element');
  const argc = spread
    ? {}
    : { argc: args.namedChildren.filter((a) => a.type !== 'comment').length };

  const values = args.namedChildren.map((a) => {
    if (a.type === 'string') {
      const parts = a.namedChildren;
      if (parts.some((p) => p.type === 'template_substitution')) {
        return { kind: 'pattern', prefix: parts[0]?.text ?? '', raw: a.text.slice(0, 120) };
      }
      return { kind: 'string', value: parts.find((p) => p.type === 'string_fragment')?.text ?? '' };
    }
    if (a.type === 'template_string') {
      const first = a.namedChildren[0];
      return first && first.type !== 'string_fragment'
        ? { kind: 'pattern', prefix: '', raw: a.text.slice(0, 120) }
        : { kind: 'pattern', prefix: first?.text ?? '', raw: a.text.slice(0, 120) };
    }
    if (a.type === 'number') return { kind: 'int', value: Number(a.text) };
    if (['arrow_function', 'function_expression', 'function'].includes(a.type)) {
      return { kind: 'closure', line: a.startPosition.row + 1 };
    }
    return { kind: 'expr', value: a.text.slice(0, 120) };
  });

  return { meta: { ...argc, ...(values.length > 0 ? { args: values } : {}) } };
}

/**
 * A doc comment sits above the `export` keyword, not above the declaration
 * inside it, so the lookup starts from the outermost export wrapper.
 */
function documentable(node: Node): Node {
  let current = node;
  while (current.parent && ['export_statement', 'lexical_declaration', 'variable_declaration'].includes(current.parent.type)) {
    current = current.parent;
  }
  return current;
}

function docOf(node: Node, input: ExtractInput): { doc: string } | Record<string, never> {
  const doc = docCommentAbove(documentable(node), input.source, COMMENT_TYPES);
  return doc ? { doc } : {};
}

function inlineOf(node: Node, input: ExtractInput): { inlineSource: string } | Record<string, never> {
  const inline = inlineSourceOf(node, input.source);
  return inline ? { inlineSource: inline } : {};
}

function signatureOf(node: Node, input: ExtractInput): { signature: string } | Record<string, never> {
  const body = node.namedChildren.find((c) =>
    ['statement_block', 'class_body', 'interface_body', 'enum_body', 'object_type'].includes(c.type));
  const end = body ? body.startIndex : node.endIndex;
  const text = input.source.slice(node.startIndex, end).trim().replace(/\s+/g, ' ');
  if (text.length === 0 || text.length > 400) return {};
  return { signature: text };
}
