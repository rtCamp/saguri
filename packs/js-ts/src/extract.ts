import { parseDoc } from '@saguri/parse';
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

/** Expressions whose value is whatever the thing they call returns. */
const CALL_EXPRESSIONS = ['call_expression', 'new_expression'];

class Context {
  readonly scopes: ExtractedScope[] = [];
  readonly symbols: ExtractedSymbol[] = [];
  readonly bindings: ExtractedBinding[] = [];
  readonly refs: ExtractedRef[] = [];
  readonly imports: ExtractedImport[] = [];
  readonly stack: number[] = [];
  container: string | null = null;
  /** The local an assignment's right-hand side flows into, by source offset:
   *  `const seed = make()` types `seed` with whatever `make` returns, and only
   *  the resolver knows what that is. */
  assignTo: { off: number; name: string } | null = null;
  /** Scope of the enclosing class: where a field's type belongs, since `this.x`
   *  means the same thing in every method. */
  containerScope: number | null = null;
  anonymousCount = 0;
  #next = 0;

  get scope(): number | null {
    return this.stack.at(-1) ?? null;
  }

  openScope(kind: ScopeKind, name: string | null, node: Node): number {
    const localId = this.#next++;
    const pos = positionOf(node);
    this.scopes.push({
      localId,
      parentLocalId: this.scope,
      kind,
      name,
      lineStart: pos.lineStart,
      lineEnd: pos.lineEnd,
      offStart: pos.offStart,
      offEnd: pos.offEnd,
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
    meta: {
      module: input.root.namedChildren.some(
        (node) => node.type === 'import_statement' || node.type === 'export_statement',
      ),
    },
    ...positionOf(input.root),
  });

  visitChildren(input.root, ctx, input);
  ctx.closeScope();

  return {
    scopes: ctx.scopes,
    symbols: ctx.symbols,
    bindings: ctx.bindings,
    refs: ctx.refs,
    imports: ctx.imports,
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
    case 'export_statement':
      visitReexport(node, ctx);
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
      // Returns: visitVariable descends into the initialiser itself. Falling
      // through to the generic descent visited it twice, which duplicated every
      // ref inside `const x = f({ ... })` -- and, once object literals declared
      // symbols, every symbol too.
      return visitVariable(node, ctx, input);
    case 'pair':
      if (visitObjectMethod(node, ctx, input)) return;
      break;
    case 'public_field_definition':
    case 'property_signature':
      visitField(node, ctx, input);
      break;
    case 'arrow_function':
    case 'function_expression':
    case 'function':
      return visitAnonymous(node, ctx, input);
    case 'assignment_expression':
      bindAssignment(node, ctx);
      break;
    case 'if_statement':
      return visitIf(node, ctx, input);
    case 'call_expression':
      visitCall(node, ctx);
      break;
    case 'new_expression':
      visitNew(node, ctx);
      break;
    case 'jsx_opening_element':
    case 'jsx_self_closing_element':
      visitJsxElement(node, ctx);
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
      ctx.bindings.push({
        scopeLocalId: scope,
        localName: child.text,
        targetQname: 'default',
        kind: 'import',
        ...from,
      });
    } else if (child.type === 'namespace_import') {
      const alias = child.namedChildren.find((c) => c.type === 'identifier');
      if (alias)
        ctx.bindings.push({
          scopeLocalId: scope,
          localName: alias.text,
          targetQname: null,
          kind: 'import',
          ...from,
        });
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

/**
 * `export * from './base'` and `export { a, b as c } from './x'`.
 *
 * A barrel file declares nothing and exports everything, and it is how every
 * modern TypeScript package presents itself: `import { AuthError } from
 * './backend'` names a file whose only content is re-exports. Recorded as import
 * bindings so the resolver can follow the hop -- the same shape Python's
 * `__init__.py` already produced, which is why that case worked and this one did
 * not.
 *
 * A star export has no name to bind, so the module goes in the binding's *name*:
 * one row per re-exported module, since (scope, name) is unique and a file may
 * re-export several.
 */
function visitReexport(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;

  const source = field(node, 'source');
  const specifier = source?.namedChildren.find((c) => c.type === 'string_fragment')?.text;
  if (node.children.some((c) => c.type === 'default')) {
    const value = field(node, 'value');
    const name = value
      ? value.type === 'identifier'
        ? value.text
        : null
      : fieldText(field(node, 'declaration') ?? node, 'name');
    if (name)
      ctx.bindings.push({ scopeLocalId: scope, localName: '=default', targetQname: name, kind: 'alias' });
    return;
  }

  const clause = node.namedChildren.find((c) => c.type === 'export_clause');
  // `export const x = 1` has no source: a declaration, handled elsewhere.
  if (!specifier && !clause) return;

  const from = specifier ? { sourceModule: specifier, kind: 'import' as const } : { kind: 'alias' as const };
  if (!clause) {
    ctx.bindings.push({ scopeLocalId: scope, localName: `*${specifier}`, targetQname: null, ...from });
    return;
  }

  for (const spec of clause.namedChildren) {
    if (spec.type !== 'export_specifier') continue;
    const [name, alias] = spec.namedChildren.filter((c) => c.type === 'identifier' || c.type === 'string');
    if (!name || (!specifier && !alias)) continue;
    ctx.bindings.push({
      scopeLocalId: scope,
      // `=` marks a name only other files see: here `o` may be another function.
      localName: specifier ? (alias ?? name).text : `=${alias!.text}`,
      targetQname: name.text,
      ...from,
    });
  }
}

function visitClassLike(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  if (!name) return;

  const outer = ctx.scope;
  const pos = positionOf(node);
  const previous = ctx.container;
  const previousScope = ctx.containerScope;
  ctx.container = qualify(null, name);

  const opened = ctx.openScope('class', name, node);
  ctx.containerScope = opened;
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
  ctx.bindings.push({ scopeLocalId: opened, localName: 'this', targetQname: name, kind: 'this' });

  for (const heritage of node.namedChildren) {
    if (heritage.type !== 'class_heritage') continue;
    for (const clause of heritage.namedChildren) {
      const role = clause.type === 'implements_clause' ? 'implements' : 'extends';
      // Plain JavaScript names the parent right here, with no clause around it.
      for (const target of clause.type.endsWith('_clause') ? clause.namedChildren : [clause]) {
        if (!['identifier', 'type_identifier', 'member_expression'].includes(target.type)) continue;
        const p = positionOf(target);
        ctx.refs.push({
          scopeLocalId: ctx.scope,
          name: target.text.split('.').pop()!,
          receiver: null,
          role,
          line: p.lineStart,
          col: p.colStart,
          off: p.offStart,
        });
      }
    }
  }

  visitChildren(node, ctx, input);
  ctx.closeScope();
  ctx.container = previous;
  ctx.containerScope = previousScope;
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
    name,
    qname,
    opensScopeLocalId: opened,
    ...pos,
    ...docOf(node, input),
    ...signatureOf(node, input),
    ...inlineOf(node, input),
    meta: {
      ...arityOf(node),
      exported: documentable(node).type === 'export_statement',
      // Runs whenever the class, or a subclass declaring none, is constructed.
      ...(isMethod && name === 'constructor' ? { initializer: true } : {}),
      // `#run` is private to its class: a subclass's `#run` is another method.
      ...(isMethod && name.startsWith('#') ? { visibility: 'private' } : {}),
    },
  });

  pushReturnTypeRef(node, ctx);
  bindParameters(node, ctx);
  visitChildren(node, ctx, input);
  ctx.closeScope();
}

/**
 * `removePlayer: function (t) { ... }` -- a method of an object literal.
 *
 * The whole Backbone-era half of WordPress is written this way: an object
 * literal handed to `Backbone.View.extend()` or `_.extend()`, its members called
 * as `this.removePlayer()`. Nothing here declared a symbol for them, so
 * `this.toggleNav()` in media/views/frame/edit-attachments.js had no target 22
 * lines from the declaration -- an extraction gap that read as a resolution
 * failure. Three of the labelled sample's misses were this, and they are the
 * shape of thousands.
 *
 * Recorded as a *method*: an object literal's member cannot be called without a
 * receiver, which is what the kind check on the loose rungs needs to know.
 *
 * Returns true when it took ownership of the node, so the caller does not
 * descend into it twice.
 */
function visitObjectMethod(node: Node, ctx: Context, input: ExtractInput): boolean {
  const key = field(node, 'key');
  const value = field(node, 'value');
  if (!key || !value) return false;
  if (!['arrow_function', 'function_expression', 'function'].includes(value.type)) return false;

  const name =
    key.type === 'string' ? key.namedChildren.find((c) => c.type === 'string_fragment')?.text : key.text;
  if (!name) return false;

  const outer = ctx.scope;
  const opened = ctx.openScope('function', name, value);
  ctx.symbols.push({
    scopeLocalId: outer,
    kind: 'method',
    name,
    qname: qualify(ctx.container, name),
    opensScopeLocalId: opened,
    ...positionOf(node),
    ...docOf(node, input),
    ...inlineOf(value, input),
    meta: {
      ...arityOf(value),
      ...(namespaceObjectOf(node) ? { namespaceObject: namespaceObjectOf(node) } : {}),
    },
  });

  bindParameters(value, ctx);
  visitChildren(value, ctx, input);
  ctx.closeScope();
  return true;
}

/**
 * The stable object path owning a literal method.
 *
 * `wp.media.view = { frame: { open() {} } }` declares a method on the
 * cross-file namespace object `wp.media.view.frame`. The old extractor kept
 * only `open`, throwing away the one piece of evidence a caller writes too.
 */
function namespaceObjectOf(pair: Node): string | null {
  const parts: string[] = [];
  let object = pair.parent;
  if (!object || object.type !== 'object') return null;

  while (true) {
    const parent: Node | null = object.parent;
    if (!parent) return null;

    if (parent.type === 'pair' && field(parent, 'value')?.startIndex === object.startIndex) {
      const key = field(parent, 'key');
      if (!key || !/^[A-Za-z_$][\w$]*$/.test(key.text)) return null;
      parts.unshift(key.text);
      object = parent.parent;
      if (!object || object.type !== 'object') return null;
      continue;
    }

    if (parent.type === 'variable_declarator' && field(parent, 'value')?.startIndex === object.startIndex) {
      const name = field(parent, 'name');
      if (name?.type !== 'identifier') return null;
      return [name.text, ...parts].join('.');
    }

    if (parent.type === 'assignment_expression' && field(parent, 'right')?.startIndex === object.startIndex) {
      const left = field(parent, 'left');
      if (!left || !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(left.text)) return null;
      return [left.text, ...parts].join('.');
    }

    // A literal used only as an argument has no durable cross-file name.
    return null;
  }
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

/** `const save = () => ...` declares a function called `save`. */
function visitNamedFunction(node: Node, name: string, value: Node, ctx: Context, input: ExtractInput): void {
  const outer = ctx.scope;
  const opened = ctx.openScope('function', name, value);
  ctx.symbols.push({
    scopeLocalId: outer,
    kind: 'function',
    name,
    qname: qualify(ctx.container, name),
    opensScopeLocalId: opened,
    ...positionOf(node),
    ...docOf(node.parent ?? node, input),
    ...inlineOf(node, input),
    meta: arityOf(value),
  });
  bindParameters(value, ctx);
  visitChildren(value, ctx, input);
  ctx.closeScope();
}

function visitVariable(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  const value = field(node, 'value');
  if (!name) return;

  if (value && ['arrow_function', 'function_expression', 'function'].includes(value.type))
    return visitNamedFunction(node, name, value, ctx, input);

  ctx.symbols.push({
    scopeLocalId: ctx.scope,
    kind: 'variable',
    name,
    qname: qualify(ctx.container, name),
    ...positionOf(node),
    // The written text of a constant string, so a framework pass can read a path or name built from it.
    ...(value && ['string', 'template_string'].includes(value.type) && node.parent?.child(0)?.type === 'const'
      ? { meta: { value: value.text.slice(0, 512) } }
      : {}),
  });

  // `const q = new Q()` and `const q: Q = make()` both state what `q` is; and
  // `const seed = make()` states it too, once the resolver knows what `make`
  // returns.
  if (value?.type === 'call_expression' && !annotatedType(node)) {
    ctx.assignTo = { off: value.startIndex, name };
  }
  const stated = annotatedType(node) ?? newlyCreatedType(value);
  const pattern = field(node, 'name');
  const module = requiredModule(value);
  if (pattern && module && ctx.scope !== null) {
    bindRequired(pattern, module, ctx.scope, ctx);
  } else if (pattern && pattern.type !== 'identifier' && ctx.scope !== null) {
    // `const { onSend } = props` names what is on that object; what `useDraft()` returned, nobody here says.
    bindPattern(
      pattern,
      value && ['identifier', 'member_expression'].includes(value.type) ? 'alias' : 'assign',
      ctx.scope,
      ctx,
    );
  } else if (stated && ctx.scope !== null) {
    ctx.bindings.push({ scopeLocalId: ctx.scope, localName: name, targetQname: stated, kind: 'assign' });
  }

  // `visit`, not `visitChildren`: the initialiser itself may be the node that
  // matters -- `new User()` is a reference, and descending past it loses it.
  if (value) visit(value, ctx, input);
}

function visitField(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  if (!name) return;

  // `private seed: Seed` and `seed = new Seed()` are the same statement of type.
  const stated = annotatedType(node) ?? newlyCreatedType(field(node, 'value'));
  if (stated && ctx.containerScope !== null) {
    ctx.bindings.push({
      scopeLocalId: ctx.containerScope,
      localName: `this.${name}`,
      targetQname: stated,
      kind: 'field',
    });
  }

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
  'any',
  'unknown',
  'never',
  'void',
  'undefined',
  'null',
  'string',
  'number',
  'boolean',
  'bigint',
  'symbol',
  'object',
  'this',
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
  const params = field(node, 'parameters') ?? node.namedChildren.find((c) => c.type === 'formal_parameters');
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

/**
 * `function make(): Seed` -- a declared return type, as a reference.
 *
 * A reference rather than a note in meta, so it resolves on the same ladder as
 * everything else and produces a `returns` edge. It is also what lets a local
 * assigned from a call be typed: `const seed = make(); seed.save()`.
 */
function pushReturnTypeRef(node: Node, ctx: Context): void {
  const annotation = field(node, 'return_type');
  const inner = annotation?.namedChildren[0] ?? null;
  if (!inner || inner.type !== 'type_identifier') {
    const type = parseDoc(
      ctx.symbols.find((symbol) => symbol.opensScopeLocalId === ctx.scope)?.doc,
    ).returns[0]?.match(/^\{([A-Za-z_$][\w$]*)\}/)?.[1];
    if (type && !NON_NOMINAL_TYPES.has(type)) {
      const pos = positionOf(node);
      ctx.refs.push({
        scopeLocalId: ctx.scope,
        name: type,
        receiver: null,
        role: 'return-type',
        line: pos.lineStart,
        col: pos.colStart,
        off: pos.offStart,
      });
    }
    return;
  }
  if (NON_NOMINAL_TYPES.has(inner.text)) return;

  const pos = positionOf(inner);
  ctx.refs.push({
    scopeLocalId: ctx.scope,
    name: inner.text,
    receiver: null,
    role: 'return-type',
    line: pos.lineStart,
    col: pos.colStart,
    off: pos.offStart,
  });
}

/** The module in `require('./x')` or `await import('./x')`. */
function requiredModule(value: Node | null): string | null {
  const call = value?.type === 'await_expression' ? value.namedChildren[0] : value;
  if (call?.type !== 'call_expression' || !/^(require|import)$/.test(field(call, 'function')?.text ?? ''))
    return null;
  const [module] = field(call, 'arguments')?.namedChildren ?? [];
  return module?.type === 'string' ? module.text.slice(1, -1) : null;
}

/** `const { run, stop: halt } = require('./x')` names what an import of the same file would. */
function bindRequired(pattern: Node, sourceModule: string, scope: number, ctx: Context): void {
  const bind = (localName: string, targetQname: string | null) => {
    ctx.bindings.push({ scopeLocalId: scope, localName, targetQname, sourceModule, kind: 'import' });
  };
  if (pattern.type === 'identifier') bind(pattern.text, null);
  for (const part of pattern.namedChildren) {
    const value = field(part, 'value');
    if (part.type === 'shorthand_property_identifier_pattern') bind(part.text, part.text);
    else if (part.type === 'pair_pattern' && value?.type === 'identifier')
      bind(value.text, fieldText(part, 'key'));
  }
}

/** `{ id, url: path }`: each name hides an outer one, though nothing states its type. */
function bindPattern(pattern: Node, kind: 'prop' | 'alias' | 'assign', scope: number, ctx: Context): void {
  if (pattern.type === 'identifier' || pattern.type === 'shorthand_property_identifier_pattern') {
    // `{ onChange: n }` renames it, so nothing else spelled `n` is meant.
    const renamed =
      pattern.parent?.type === 'pair_pattern' && field(pattern.parent, 'key')?.text !== pattern.text;
    ctx.bindings.push({
      scopeLocalId: scope,
      localName: pattern.text,
      targetQname: null,
      kind: renamed ? 'assign' : kind,
    });
  }
  // `{ cards = defaultCards() }` names only `cards`: the default is read, not bound.
  const left = pattern.type.endsWith('assignment_pattern') ? field(pattern, 'left') : null;
  for (const part of left ? [left] : pattern.namedChildren) bindPattern(part, kind, scope, ctx);
}

function bindParameters(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;
  const docs = parseDoc(ctx.symbols.find((symbol) => symbol.opensScopeLocalId === scope)?.doc);
  const params = field(node, 'parameters') ?? node.namedChildren.find((c) => c.type === 'formal_parameters');
  const single = field(node, 'parameter');
  if (!params && !single) return;

  for (const param of params?.namedChildren ?? [single!]) {
    const pattern =
      field(param, 'pattern') ?? param.namedChildren.find((c) => c.type === 'identifier') ?? param;
    if (pattern.type !== 'identifier') {
      bindPattern(pattern, 'prop', scope, ctx);
      continue;
    }
    const typeNode = field(param, 'type');
    const typeName = typeNode
      ? (typeNode.namedChildren[0]?.text ?? typeNode.text.replace(/^:\s*/, ''))
      : (docs.params.find((param) => param.name === pattern.text)?.type ?? null);
    ctx.bindings.push({
      scopeLocalId: scope,
      localName: pattern.text,
      targetQname:
        typeName && /^[A-Za-z_$][\w$]*$/.test(typeName) && !NON_NOMINAL_TYPES.has(typeName) ? typeName : null,
      kind: 'param',
    });
  }
}

/**
 * `this.seed = new Seed()` and `const q = new Q()` -- types stated by assignment.
 *
 * The plan called attribute-chain receivers like `this.seed.save()` the largest
 * defect class and put them in the ambiguous tier. A field assigned a `new` in
 * the constructor states its type as plainly as a signature does, and the
 * receiver is matched textually, so binding `this.seed` on the class scope is all
 * it takes. Anything other than a `new` or an annotation names no class, and a
 * guessed type is worse than none.
 */
function bindAssignment(node: Node, ctx: Context): void {
  const left = field(node, 'left');
  const right = field(node, 'right');
  if (!left) return;

  // `x = make()`: the call is visited next and records that its result becomes
  // `x`. What it returns is a question only the resolver can answer.
  if (right && right.type === 'call_expression' && left.type === 'identifier') {
    ctx.assignTo = { off: right.startIndex, name: left.text };
  }

  const type = newlyCreatedType(right);
  if (!type) return;

  if (left.type === 'identifier' && ctx.scope !== null) {
    ctx.bindings.push({ scopeLocalId: ctx.scope, localName: left.text, targetQname: type, kind: 'assign' });
    return;
  }

  // `this.x = new Foo()`, in whatever method it is written in: the field belongs
  // to the class, not to the constructor.
  const name = thisPropertyName(left);
  if (name && ctx.containerScope !== null) {
    ctx.bindings.push({
      scopeLocalId: ctx.containerScope,
      localName: `this.${name}`,
      targetQname: type,
      kind: 'field',
    });
  }
}

/**
 * `if (x instanceof Foo) { ... }` types `x` inside the body, and only there.
 *
 * The narrowed binding lives in a block scope over the consequence, so the
 * nearest binding wins inside it and whatever the name means elsewhere is
 * untouched.
 */
function visitIf(node: Node, ctx: Context, input: ExtractInput): void {
  const body = field(node, 'consequence');
  const narrowing = instanceofNarrowing(field(node, 'condition'));

  for (const child of node.namedChildren) {
    // By position: web-tree-sitter hands out a fresh wrapper per access, so the
    // consequence node and the same child are never the same object.
    const isBody = body !== null && child.startIndex === body.startIndex;
    if (isBody && narrowing && ctx.scope !== null) {
      ctx.openScope('block', null, child);
      ctx.bindings.push({
        scopeLocalId: ctx.scope!,
        localName: narrowing.name,
        targetQname: narrowing.type,
        kind: 'assign',
      });
      visitChildren(child, ctx, input);
      ctx.closeScope();
      continue;
    }
    visit(child, ctx, input);
  }
}

function instanceofNarrowing(condition: Node | null): { name: string; type: string } | null {
  let node = condition;
  while (node && node.type === 'parenthesized_expression') node = node.namedChildren[0] ?? null;
  if (!node || node.type !== 'binary_expression') return null;
  if (field(node, 'operator')?.text !== 'instanceof') return null;

  const left = field(node, 'left');
  const right = field(node, 'right');
  if (!left || !right) return null;
  if (right.type !== 'identifier' && right.type !== 'type_identifier') return null;

  if (left.type === 'identifier') return { name: left.text, type: right.text };
  const property = thisPropertyName(left);
  return property ? { name: `this.${property}`, type: right.text } : null;
}

/** The callee of a call expression, whose reference carries its resolution. */
function innerCallee(call: Node): Node | null {
  const target = calleeOf(call) ?? field(call, 'constructor');
  if (!target) return null;
  if (target.type === 'member_expression') return field(target, 'property');
  return target.type === 'identifier' ? target : null;
}

/** The property name in `this.x`, or null for anything else. */
function thisPropertyName(node: Node): string | null {
  if (node.type !== 'member_expression') return null;
  const object = field(node, 'object');
  const property = field(node, 'property');
  return object?.type === 'this' && property ? property.text : null;
}

/** The class a `new` expression names. */
function newlyCreatedType(node: Node | null): string | null {
  if (!node || node.type !== 'new_expression') return null;
  const target = field(node, 'constructor') ?? node.namedChildren[0];
  return target && target.type === 'identifier' ? target.text : null;
}

/** A nominal TypeScript annotation: `x: Seed`, never `x: string` or `x: A | B`. */
function annotatedType(node: Node): string | null {
  const annotation = field(node, 'type');
  const inner = annotation?.namedChildren[0] ?? null;
  if (!inner || inner.type !== 'type_identifier') return null;
  return NON_NOMINAL_TYPES.has(inner.text) ? null : inner.text;
}

/** What a call names. The grammar reads `await get<T>(x)` as a call of `await get`, so the `await` is stepped over. */
function calleeOf(call: Node): Node | null {
  const target = field(call, 'function');
  return target?.type === 'await_expression' ? (target.namedChildren[0] ?? null) : target;
}

function visitCall(node: Node, ctx: Context): void {
  const target = calleeOf(node);
  if (!target) return;

  if (target.type === 'identifier') {
    push(ctx, target, target.text, null, 'call');
  } else if (target.type === 'member_expression') {
    const property = field(target, 'property');
    const object = field(target, 'object');
    // `fetch(url).then(...)`: the receiver is another call, and what that call
    // returns is the only thing that says what this one is called on. Recorded
    // as the offset of the inner call's own reference.
    const inner = object && CALL_EXPRESSIONS.includes(object.type) ? innerCallee(object) : null;
    if (property) {
      push(
        ctx,
        property,
        property.text,
        object?.text ?? null,
        'call',
        inner ? { receiverRefOff: positionOf(inner).offStart } : {},
      );
    }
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

/**
 * `<CodeViewer file={f} />` is a call to CodeViewer.
 *
 * A React codebase writes most of its first-party calls this way, and without
 * this none of them is a reference at all: on one 19-package workspace `App.tsx`
 * imported `CodeViewer` and `MarkdownContent`, both were indexed as functions in
 * the file next door, and the graph held no edge between them because a JSX tag
 * name is not an `identifier` in a `call_expression`. Every component-to-
 * component edge in the repository was missing.
 *
 * Only capitalised tags. JSX resolves a lowercase tag to a string -- `<div>` is
 * the DOM element, not a symbol this repository declares -- and the case rule is
 * the language's own, not a heuristic. `<Ui.Panel>` records `Panel` on receiver
 * `Ui`, which is what a member call records too, so a namespace import resolves
 * by the path that already exists.
 *
 * The closing tag is deliberately not visited: `<Foo></Foo>` is one call.
 */
function visitJsxElement(node: Node, ctx: Context): void {
  const target = field(node, 'name');
  if (!target) return;

  if (target.type === 'identifier') {
    if (!isComponentName(target.text)) return;
    push(ctx, target, target.text, null, 'call');
    return;
  }

  // `<Ui.Panel />` and `<a.b.C />`: the last segment is the component.
  if (target.type === 'member_expression' || target.type === 'nested_identifier') {
    const property = field(target, 'property') ?? target.namedChildren.at(-1);
    const object = field(target, 'object') ?? target.namedChildren[0];
    if (!property || !isComponentName(property.text)) return;
    push(ctx, property, property.text, object?.text ?? null, 'call');
  }
  // A namespaced tag (`<svg:rect>`) names no symbol this repository declares.
}

/** JSX's own rule: a capitalised tag is a value, a lowercase one is a string. */
function isComponentName(name: string): boolean {
  const first = name[0];
  return first !== undefined && first >= 'A' && first <= 'Z';
}

function push(
  ctx: Context,
  node: Node,
  name: string,
  receiver: string | null,
  role: 'call' | 'new',
  extra: Record<string, unknown> = {},
): void {
  const pos = positionOf(node);
  const callee = node.parent?.type === 'member_expression' ? node.parent : node;
  const call = callee.parent?.type === 'await_expression' ? callee.parent.parent : callee.parent;
  const args = argumentMeta(call).meta ?? {};
  // The call expression itself is what an assignment's right-hand side is, and
  // `push` is handed the callee -- so the offset compared here is the outer node's.
  const pending = ctx.assignTo;
  const assigns = call && pending && pending.off === call.startIndex ? { assigns: pending.name } : {};
  if (Object.keys(assigns).length > 0) ctx.assignTo = null;

  const meta = { ...args, ...assigns, ...extra };
  ctx.refs.push({
    scopeLocalId: ctx.scope,
    name,
    receiver,
    role,
    line: pos.lineStart,
    col: pos.colStart,
    off: pos.offStart,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  });
}

/** Literal call arguments, so framework passes need no AST. */
function argumentMeta(call: Node | null): { meta: Record<string, unknown> } | Record<string, never> {
  if (!call) return {};
  const args = call.namedChildren.find((c) => c.type === 'arguments');
  if (!args) return {};

  // The count is evidence even when no argument is a literal. A spread makes it
  // unknown, and an unknown count must filter nothing, so it goes unrecorded.
  const given = args.namedChildren.filter((a) => a.type !== 'comment');
  const spread = given.some((a) => a.type === 'spread_element');
  const argc = spread ? {} : { argc: given.length };

  const values = given.map((a) => {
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
    if (a.type === 'object' || a.type === 'array') return argumentLiteral(a);
    return { kind: 'expr', value: a.text.slice(0, 512) };
  });

  return { meta: { ...argc, ...(values.length > 0 ? { args: values } : {}) } };
}

/**
 * A doc comment sits above the `export` keyword, not above the declaration
 * inside it, so the lookup starts from the outermost export wrapper.
 */
function documentable(node: Node): Node {
  let current = node;
  while (
    current.parent &&
    ['export_statement', 'lexical_declaration', 'variable_declaration'].includes(current.parent.type)
  ) {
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
    ['statement_block', 'class_body', 'interface_body', 'enum_body', 'object_type'].includes(c.type),
  );
  const end = body ? body.startIndex : node.endIndex;
  const text = input.source.slice(node.startIndex, end).trim().replace(/\s+/g, ' ');
  if (text.length === 0 || text.length > 400) return {};
  return { signature: text };
}

function argumentLiteral(node: Node, depth = 0): Record<string, unknown> {
  if (node.type === 'string')
    return {
      kind: 'string',
      value: node.namedChildren.find((part) => part.type === 'string_fragment')?.text ?? '',
    };
  if (node.type === 'number') return { kind: 'int', value: Number(node.text) };
  if (['arrow_function', 'function_expression', 'function'].includes(node.type))
    return { kind: 'closure', line: node.startPosition.row + 1 };
  if (node.type === 'object' && depth < 8) {
    const value: Record<string, unknown> = {};
    for (const pair of node.namedChildren) {
      const key = field(pair, 'key'),
        child = field(pair, 'value');
      if (key && child) value[key.text.replace(/^['"]|['"]$/g, '')] = argumentLiteral(child, depth + 1);
      // `{ method }` and `{ ...options }`: named, but not readable here.
      else if (pair.type === 'shorthand_property_identifier' || pair.type === 'spread_element')
        value[pair.text] = { kind: 'expr', value: pair.text };
    }
    return { kind: 'object', value };
  }
  if (node.type === 'array' && depth < 8)
    return { kind: 'array', value: node.namedChildren.map((child) => argumentLiteral(child, depth + 1)) };
  return { kind: 'expr', value: node.text.slice(0, 512) };
}
