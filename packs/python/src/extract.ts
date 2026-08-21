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
import { cleanDocComment, field, fieldText, inlineSourceOf, positionOf } from '@saguri/parse';

import type { ScopeKind } from '@saguri/core';

/**
 * Python extraction.
 *
 * Documentation comes from docstrings rather than preceding comments, so this
 * pack reads the first statement of a body instead of using the shared
 * comment-above helper -- the sort of per-language difference that has to live
 * in a pack rather than a shared base class. Prototype puts a `.py`-specific
 * docstring reader inside its supposedly language-neutral indexer.
 */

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

const qualify = (container: string | null, name: string) =>
  container ? `${container}.${name}` : name;

export function extractPython(input: ExtractInput): ExtractResult {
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
    case 'import_from_statement':
      visitImportFrom(node, ctx);
      break;
    case 'class_definition':
      return visitClass(node, ctx, input);
    case 'function_definition':
      return visitFunction(node, ctx, input);
    case 'lambda':
      return visitLambda(node, ctx, input);
    case 'call':
      visitCall(node, ctx);
      break;
    case 'assignment':
      visitAssignment(node, ctx);
      break;
    default:
      break;
  }
  visitChildren(node, ctx, input);
}

function visitImport(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;

  for (const child of node.namedChildren) {
    if (child.type === 'dotted_name') {
      const full = child.text;
      const local = full.split('.')[0]!;
      ctx.bindings.push({ scopeLocalId: scope, localName: local, targetQname: full, kind: 'import', sourceModule: full });
      ctx.imports.push({ specifier: full, scopeLocalId: scope, line: positionOf(child).lineStart, kind: 'import' });
    } else if (child.type === 'aliased_import') {
      const name = child.namedChildren.find((c) => c.type === 'dotted_name');
      const alias = fieldText(child, 'alias') ?? child.namedChildren.at(-1)?.text;
      if (name && alias) {
        ctx.bindings.push({ scopeLocalId: scope, localName: alias, targetQname: name.text, kind: 'import', sourceModule: name.text });
        ctx.imports.push({ specifier: name.text, scopeLocalId: scope, line: positionOf(child).lineStart, kind: 'import' });
      }
    }
  }
}

function visitImportFrom(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;

  const children = node.namedChildren;
  const moduleNode = children[0];
  const module = moduleNode?.text ?? '';
  if (module) {
    ctx.imports.push({ specifier: module, scopeLocalId: scope, line: positionOf(node).lineStart, kind: 'import' });
  }

  for (const child of children.slice(1)) {
    if (child.type === 'dotted_name') {
      const name = child.text.split('.').pop()!;
      ctx.bindings.push({ scopeLocalId: scope, localName: name, targetQname: name, kind: 'import', ...(module ? { sourceModule: module } : {}) });
    } else if (child.type === 'aliased_import') {
      const original = child.namedChildren.find((c) => c.type === 'dotted_name')?.text;
      const alias = fieldText(child, 'alias') ?? child.namedChildren.at(-1)?.text;
      if (original && alias) {
        ctx.bindings.push({
          scopeLocalId: scope, localName: alias,
          targetQname: original.split('.').pop()!, kind: 'import',
          ...(module ? { sourceModule: module } : {}),
        });
      }
    }
  }
}

function visitClass(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  if (!name) return;

  const outer = ctx.scope;
  const pos = positionOf(node);
  const previous = ctx.container;
  ctx.container = name;

  const opened = ctx.openScope('class', name, node);
  ctx.symbols.push({
    scopeLocalId: outer, kind: 'class', name, qname: name,
    opensScopeLocalId: opened, ...pos,
    ...docstringOf(node), ...signatureOf(node, input),
  });

  // Base classes.
  const bases = field(node, 'superclasses') ?? node.namedChildren.find((c) => c.type === 'argument_list');
  for (const base of bases?.namedChildren ?? []) {
    if (base.type !== 'identifier' && base.type !== 'attribute') continue;
    const p = positionOf(base);
    ctx.refs.push({
      scopeLocalId: ctx.scope, name: base.text.split('.').pop()!, receiver: null,
      role: 'extends', line: p.lineStart, col: p.colStart, off: p.offStart,
    });
  }

  visitChildren(node, ctx, input);
  ctx.closeScope();
  ctx.container = previous;
}

function visitFunction(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  if (!name) return;

  const isMethod = ctx.container !== null;
  const qname = qualify(ctx.container, name);
  const outer = ctx.scope;
  const pos = positionOf(node);

  const opened = ctx.openScope('function', name, node);
  ctx.symbols.push({
    scopeLocalId: outer,
    kind: isMethod ? 'method' : 'function',
    name, qname,
    opensScopeLocalId: opened, ...pos,
    ...docstringOf(node), ...signatureOf(node, input), ...inlineOf(node, input),
    meta: arityOf(node, isMethod),
  });

  bindParameters(node, ctx);
  visitChildren(node, ctx, input);
  ctx.closeScope();
}

/**
 * How many arguments this declaration can be called with.
 *
 * Python is the strict case: too few or too many is a TypeError, so both bounds
 * are real evidence. `*args` or `**kwargs` removes the upper one.
 *
 * `self` is not counted for a method. The receiver supplies it at the call site
 * -- `doc.save()` passes no arguments and `Document.save(self)` declares one --
 * and counting it would make every method look like it needs one more argument
 * than it does. A `staticmethod` has no implicit receiver and is left alone.
 */
function arityOf(node: Node, isMethod: boolean): { arity: { min: number; max: number | null } } | Record<string, never> {
  const params = field(node, 'parameters');
  if (!params) return {};

  let min = 0;
  let max: number | null = 0;
  let first = true;
  for (const param of params.namedChildren) {
    if (param.type === 'comment') continue;

    if (param.type === 'list_splat_pattern' || param.type === 'dictionary_splat_pattern') {
      max = null;
      first = false;
      continue;
    }
    // A bare `*` separates keyword-only parameters; it is not one itself.
    if (param.type === 'keyword_separator' || param.text === '*' || param.text === '/') continue;

    const implicitReceiver = first && isMethod && !isStaticMethod(node)
      && (param.type === 'identifier' || param.type === 'typed_parameter');
    first = false;
    if (implicitReceiver) continue;

    if (max !== null) max += 1;
    if (param.type === 'identifier' || param.type === 'typed_parameter') min += 1;
  }

  return { arity: { min, max } };
}

/** `@staticmethod` -- the one method kind with no implicit first parameter. */
function isStaticMethod(node: Node): boolean {
  const decorated = node.parent;
  if (decorated?.type !== 'decorated_definition') return false;
  return decorated.namedChildren.some((c) => c.type === 'decorator' && /\bstaticmethod\b/.test(c.text));
}

function visitLambda(node: Node, ctx: Context, input: ExtractInput): void {
  const ordinal = ctx.anonymousCount++;
  const outer = ctx.scope;
  const opened = ctx.openScope('function', null, node);
  ctx.symbols.push({
    scopeLocalId: outer, kind: 'function', name: '{lambda}',
    qname: `${input.path}:{lambda#${ordinal}}`,
    discriminator: String(ordinal),
    opensScopeLocalId: opened,
    ...positionOf(node), ...inlineOf(node, input),
    meta: { anonymous: true },
  });
  visitChildren(node, ctx, input);
  ctx.closeScope();
}

function bindParameters(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;
  const params = field(node, 'parameters');
  if (!params) return;

  for (const param of params.namedChildren) {
    if (param.type === 'identifier') {
      // `self` refers to the enclosing class, which is what makes
      // `self.method()` resolvable.
      if (param.text === 'self' && ctx.container) {
        ctx.bindings.push({ scopeLocalId: scope, localName: 'self', targetQname: ctx.container, kind: 'self' });
      }
      continue;
    }
    if (param.type === 'typed_parameter' || param.type === 'typed_default_parameter') {
      const nameNode = param.namedChildren.find((c) => c.type === 'identifier');
      const typeNode = field(param, 'type');
      const typeName = typeNode?.text.replace(/\[.*$/, '').split('.').pop() ?? null;
      if (nameNode) {
        ctx.bindings.push({
          scopeLocalId: scope, localName: nameNode.text,
          targetQname: typeName && /^[A-Z]/.test(typeName) ? typeName : null,
          kind: 'param',
        });
      }
    }
  }
}

function visitAssignment(node: Node, ctx: Context): void {
  // `x = SomeClass()` teaches the resolver what `x` is.
  const left = field(node, 'left');
  const right = field(node, 'right');
  const scope = ctx.scope;
  if (!left || !right || scope === null || left.type !== 'identifier') return;
  if (right.type !== 'call') return;

  const callee = field(right, 'function');
  if (!callee || (callee.type !== 'identifier' && callee.type !== 'attribute')) return;
  const typeName = callee.text.split('.').pop()!;
  if (!/^[A-Z]/.test(typeName)) return;

  ctx.bindings.push({ scopeLocalId: scope, localName: left.text, targetQname: typeName, kind: 'alias' });
}

function visitCall(node: Node, ctx: Context): void {
  const callee = field(node, 'function');
  if (!callee) return;

  if (callee.type === 'identifier') {
    pushRef(ctx, node, callee, callee.text, null);
  } else if (callee.type === 'attribute') {
    const attribute = field(callee, 'attribute');
    const object = field(callee, 'object');
    if (attribute) pushRef(ctx, node, attribute, attribute.text, object?.text ?? null);
  }
}

function pushRef(ctx: Context, call: Node, at: Node, name: string, receiver: string | null): void {
  const pos = positionOf(at);
  ctx.refs.push({
    scopeLocalId: ctx.scope,
    name,
    receiver,
    // A capitalised bare name in Python is conventionally a constructor.
    role: receiver === null && /^[A-Z]/.test(name) ? 'new' : 'call',
    line: pos.lineStart, col: pos.colStart, off: pos.offStart,
    ...argumentMeta(call),
  });
}

function argumentMeta(call: Node): { meta: Record<string, unknown> } | Record<string, never> {
  const args = call.namedChildren.find((c) => c.type === 'argument_list');
  if (!args) return {};

  // The count is evidence even when no argument is a literal. A splat makes it
  // unknown, and an unknown count must filter nothing, so it goes unrecorded.
  const splat = args.namedChildren.some((a) => a.type === 'list_splat' || a.type === 'dictionary_splat');
  const argc = splat
    ? {}
    : { argc: args.namedChildren.filter((a) => a.type !== 'comment').length };

  const values = args.namedChildren.map((a) => {
    if (a.type === 'string') {
      const interpolated = a.namedChildren.some((p) => p.type === 'interpolation');
      const first = a.namedChildren.find((p) => p.type === 'string_content');
      if (interpolated) return { kind: 'pattern', prefix: first?.text ?? '', raw: a.text.slice(0, 120) };
      return { kind: 'string', value: first?.text ?? '' };
    }
    if (a.type === 'integer') return { kind: 'int', value: Number(a.text) };
    if (a.type === 'lambda') return { kind: 'closure', line: a.startPosition.row + 1 };
    if (a.type === 'list') {
      return {
        kind: 'array',
        value: a.namedChildren.map((e) =>
          e.namedChildren.find((p) => p.type === 'string_content')?.text ?? e.text),
      };
    }
    return { kind: 'expr', value: a.text.slice(0, 120) };
  });

  return { meta: { ...argc, ...(values.length > 0 ? { args: values } : {}) } };
}

/** The first string statement of a body, which is Python's docstring. */
function docstringOf(node: Node): { doc: string } | Record<string, never> {
  const body = field(node, 'body');
  const first = body?.namedChildren[0];
  if (first?.type !== 'expression_statement') return {};
  const literal = first.namedChildren[0];
  if (literal?.type !== 'string') return {};
  const content = literal.namedChildren.find((c) => c.type === 'string_content')?.text;
  const doc = content ? cleanDocComment(content) : undefined;
  return doc ? { doc } : {};
}

function inlineOf(node: Node, input: ExtractInput): { inlineSource: string } | Record<string, never> {
  const inline = inlineSourceOf(node, input.source);
  return inline ? { inlineSource: inline } : {};
}

function signatureOf(node: Node, input: ExtractInput): { signature: string } | Record<string, never> {
  const body = field(node, 'body');
  const end = body ? body.startIndex : node.endIndex;
  const text = input.source.slice(node.startIndex, end).trim().replace(/\s+/g, ' ').replace(/:$/, '');
  if (text.length === 0 || text.length > 400) return {};
  return { signature: text };
}
