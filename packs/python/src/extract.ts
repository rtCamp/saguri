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
import { cleanDocComment, field, fieldText, inlineSourceOf, positionOf } from '@saguri/parse';

import type { ScopeKind } from '@saguri/core';

/**
 * Python extraction.
 *
 * Documentation comes from docstrings rather than preceding comments, so this
 * pack reads the first statement of a body instead of using the shared
 * comment-above helper -- the sort of per-language difference that has to live
 * in a pack rather than a shared base class or the language-neutral indexer.
 */

class Context {
  readonly scopes: ExtractedScope[] = [];
  readonly symbols: ExtractedSymbol[] = [];
  readonly bindings: ExtractedBinding[] = [];
  readonly refs: ExtractedRef[] = [];
  readonly imports: ExtractedImport[] = [];
  readonly stack: number[] = [];
  container: string | null = null;
  /** The local an assignment's right-hand side flows into, by source offset. */
  assignTo: { off: number; name: string } | null = null;
  /** Scope of the enclosing class: where a field's type belongs, since
   *  `self.dep` means the same thing in every method. */
  containerScope: number | null = null;
  /** Module-level names this file assigns: see recordGlobalWrite. */
  readonly globalWrites = new Set<string>();
  /** The subset written by a statement that states no type for the name. */
  readonly untypedGlobalWrites = new Set<string>();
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

const qualify = (container: string | null, name: string) => (container ? `${container}.${name}` : name);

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
  if (ctx.globalWrites.size > 0) {
    const file = ctx.symbols[0]!;
    file.meta = { ...file.meta, globalWrites: [...ctx.globalWrites].sort() };
  }
  if (ctx.untypedGlobalWrites.size > 0) {
    const file = ctx.symbols[0]!;
    file.meta = { ...file.meta, untypedGlobalWrites: [...ctx.untypedGlobalWrites].sort() };
  }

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
    case 'import_from_statement':
      visitImportFrom(node, ctx);
      break;
    case 'class_definition':
      // `class x:` and `def x():` bind `x` in the scope they are written in,
      // which at module level (or under `global x`) is the global.
      recordGlobalName(ctx, fieldText(node, 'name'));
      return visitClass(node, ctx, input);
    case 'function_definition':
      recordGlobalName(ctx, fieldText(node, 'name'));
      return visitFunction(node, ctx, input);
    case 'lambda':
      return visitLambda(node, ctx, input);
    case 'call':
      visitCall(node, ctx);
      break;
    case 'assignment':
      visitAssignment(node, ctx);
      break;
    case 'for_statement': {
      // `for store in make_stores():` writes its target like an assignment.
      const left = field(node, 'left');
      if (left) recordGlobalWrite(ctx, left);
      break;
    }
    case 'augmented_assignment': {
      // `counter += 1` states no type, but it does write.
      const left = field(node, 'left');
      if (left) recordGlobalWrite(ctx, left);
      break;
    }
    case 'named_expression': {
      // `if (store := make()):` binds `store` in the enclosing scope.
      const name = field(node, 'name');
      if (name) recordGlobalWrite(ctx, name);
      break;
    }
    case 'as_pattern': {
      // `with open() as f:`, `except E as e:` and `case P() as p:`.
      const alias = field(node, 'alias');
      if (alias) recordGlobalWrite(ctx, alias);
      break;
    }
    case 'if_statement':
      return visitIf(node, ctx, input);
    case 'global_statement':
      bindGlobals(node, ctx);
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
      recordGlobalName(ctx, local);
      // `import a.b` binds `a` alone, and a second `import a.c` binds the same `a`.
      ctx.bindings.push({
        scopeLocalId: scope,
        localName: local,
        targetQname: local,
        kind: 'import',
        sourceModule: local,
      });
      ctx.imports.push({
        specifier: full,
        scopeLocalId: scope,
        line: positionOf(child).lineStart,
        kind: 'import',
      });
    } else if (child.type === 'aliased_import') {
      const name = child.namedChildren.find((c) => c.type === 'dotted_name');
      const alias = fieldText(child, 'alias') ?? child.namedChildren.at(-1)?.text;
      if (name && alias) {
        recordGlobalName(ctx, alias);
        ctx.bindings.push({
          scopeLocalId: scope,
          localName: alias,
          targetQname: name.text,
          kind: 'import',
          sourceModule: name.text,
        });
        ctx.imports.push({
          specifier: name.text,
          scopeLocalId: scope,
          line: positionOf(child).lineStart,
          kind: 'import',
        });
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
    ctx.imports.push({
      specifier: module,
      scopeLocalId: scope,
      line: positionOf(node).lineStart,
      kind: 'import',
    });
  }

  for (const child of children.slice(1)) {
    if (child.type === 'dotted_name') {
      const name = child.text.split('.').pop()!;
      recordGlobalName(ctx, name);
      ctx.bindings.push({
        scopeLocalId: scope,
        localName: name,
        targetQname: name,
        kind: 'import',
        ...(module ? { sourceModule: module } : {}),
      });
    } else if (child.type === 'aliased_import') {
      const original = child.namedChildren.find((c) => c.type === 'dotted_name')?.text;
      const alias = fieldText(child, 'alias') ?? child.namedChildren.at(-1)?.text;
      if (original && alias) {
        recordGlobalName(ctx, alias);
        ctx.bindings.push({
          scopeLocalId: scope,
          localName: alias,
          targetQname: original.split('.').pop()!,
          kind: 'import',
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
  const previousScope = ctx.containerScope;
  ctx.container = name;

  const opened = ctx.openScope('class', name, node);
  ctx.containerScope = opened;
  ctx.symbols.push({
    scopeLocalId: outer,
    kind: 'class',
    name,
    qname: name,
    opensScopeLocalId: opened,
    ...pos,
    ...docstringOf(node),
    ...signatureOf(node, input),
  });

  // Base classes.
  const bases = field(node, 'superclasses') ?? node.namedChildren.find((c) => c.type === 'argument_list');
  for (const base of bases?.namedChildren ?? []) {
    if (base.type !== 'identifier' && base.type !== 'attribute') continue;
    const p = positionOf(base);
    // Written once per class, for the first base: the one `super()` asks first.
    if (!ctx.bindings.some((b) => b.scopeLocalId === opened && b.localName === 'super()')) {
      ctx.bindings.push({
        scopeLocalId: opened,
        localName: 'super()',
        targetQname: base.text.split('.').pop()!,
        kind: 'parent',
      });
    }
    ctx.refs.push({
      scopeLocalId: ctx.scope,
      name: base.text.split('.').pop()!,
      receiver: null,
      role: 'extends',
      line: p.lineStart,
      col: p.colStart,
      off: p.offStart,
    });
  }

  visitChildren(node, ctx, input);
  ctx.closeScope();
  ctx.container = previous;
  ctx.containerScope = previousScope;
}

function visitFunction(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  if (!name) return;

  // A function written inside a method is a local function, not a member.
  const isMethod = ctx.containerScope !== null && ctx.scope === ctx.containerScope;
  const qname = qualify(ctx.container, name);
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
    ...docstringOf(node),
    ...signatureOf(node, input),
    ...inlineOf(node, input),
    // `__init__` runs whenever the class, or a subclass declaring none, is
    // called. `__run` is name-mangled per class: a subclass's is another method.
    meta: {
      ...arityOf(node, isMethod),
      ...(isMethod && name === '__init__' ? { initializer: true } : {}),
      ...(isMethod && name.startsWith('__') && !name.endsWith('__') ? { visibility: 'private' } : {}),
    },
  });

  pushReturnTypeRef(node, ctx);
  bindParameters(node, ctx);
  visitChildren(node, ctx, input);
  ctx.closeScope();
}

/**
 * `def make() -> Seed:` -- a declared return type, as a reference.
 *
 * A reference rather than a note in meta, so it resolves on the same ladder as
 * everything else and produces a `returns` edge -- and so a local assigned from
 * the call can be typed: `seed = make()` then `seed.save()`.
 */
function pushReturnTypeRef(node: Node, ctx: Context): void {
  const annotation = field(node, 'return_type');
  const inner = annotation?.namedChildren[0] ?? annotation;
  if (!inner || inner.type !== 'identifier' || !/^[A-Z]/.test(inner.text)) return;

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
function arityOf(
  node: Node,
  isMethod: boolean,
): { arity: { min: number; max: number | null } } | Record<string, never> {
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

    const implicitReceiver =
      first &&
      isMethod &&
      !isStaticMethod(node) &&
      (param.type === 'identifier' || param.type === 'typed_parameter');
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
    scopeLocalId: outer,
    kind: 'function',
    name: '{lambda}',
    qname: `${input.path}:{lambda#${ordinal}}`,
    discriminator: String(ordinal),
    opensScopeLocalId: opened,
    ...positionOf(node),
    ...inlineOf(node, input),
    meta: { anonymous: true },
  });
  visitChildren(node, ctx, input);
  ctx.closeScope();
}

function bindParameters(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;
  const docs = parseDoc(ctx.symbols.find((symbol) => symbol.opensScopeLocalId === scope)?.doc);
  const params = field(node, 'parameters');
  if (!params) return;

  for (const param of params.namedChildren) {
    if (param.type === 'identifier') {
      // `self` refers to the enclosing class, which is what makes
      // `self.method()` resolvable.
      if (param.text === 'self' && ctx.container) {
        ctx.bindings.push({
          scopeLocalId: scope,
          localName: 'self',
          targetQname: ctx.container,
          kind: 'this',
        });
        continue;
      }
      const type = docs.params.find((parameter) => parameter.name === param.text)?.type;
      ctx.bindings.push({
        scopeLocalId: scope,
        localName: param.text,
        targetQname: type && /^[A-Z][\w.]*$/.test(type) ? type : null,
        kind: 'param',
      });
      continue;
    }
    if (param.type === 'default_parameter') {
      const name = fieldText(param, 'name');
      if (name) ctx.bindings.push({ scopeLocalId: scope, localName: name, targetQname: null, kind: 'param' });
      continue;
    }
    if (param.type === 'typed_parameter' || param.type === 'typed_default_parameter') {
      const nameNode = param.namedChildren.find((c) => c.type === 'identifier');
      const typeNode = field(param, 'type');
      const typeName = typeNode?.text.replace(/\[.*$/, '').split('.').pop() ?? null;
      if (nameNode) {
        ctx.bindings.push({
          scopeLocalId: scope,
          localName: nameNode.text,
          targetQname: typeName && /^[A-Z]/.test(typeName) ? typeName : null,
          kind: 'param',
        });
      }
    }
  }
}

/**
 * `x = SomeClass()`, `x: SomeClass = ...`, and `self.dep = Dep()`.
 *
 * The last one is the plan's largest named defect class: `self.dep.save()` was
 * landing in the ambiguous tier for want of a type on the field. Assigned a
 * constructor in `__init__`, the field states its type as plainly as an
 * annotation does -- and it binds on the *class* scope, because `self.dep` means
 * the same thing in every method.
 *
 * A capitalised callee is Python's only statement that a call constructs
 * something. It is a convention rather than a rule, which is why nothing here
 * reads a lowercase factory call as a type.
 */
function visitAssignment(node: Node, ctx: Context): void {
  const left = field(node, 'left');
  const scope = ctx.scope;
  if (!left || scope === null) return;

  // `doc = get_doc(...)`: the call is visited next and records that its result
  // becomes `doc`. What it returns is a question only the resolver can answer.
  const right = field(node, 'right');
  if (right?.type === 'call' && left.type === 'identifier' && !annotatedType(node)) {
    ctx.assignTo = { off: right.startIndex, name: left.text };
  }

  const type = annotatedType(node) ?? constructedType(right);
  // Typed only when the binding below states the type; anything else is a
  // write whose value the resolver cannot read.
  recordGlobalWrite(ctx, left, type !== null && left.type === 'identifier');
  if (!type) return;

  if (left.type === 'identifier') {
    const target = scopeForAssignment(ctx, left.text);
    if (target === null) return;
    ctx.bindings.push({ scopeLocalId: target, localName: left.text, targetQname: type, kind: 'assign' });
    return;
  }

  const property = selfAttributeName(left);
  if (property && ctx.containerScope !== null) {
    ctx.bindings.push({
      scopeLocalId: ctx.containerScope,
      localName: `self.${property}`,
      targetQname: type,
      kind: 'field',
    });
  }
}

/**
 * `global registry` says this name is not a local.
 *
 * It states no type by itself; the resolver carries one across from whichever
 * function that also declares it global assigns a constructor to it.
 */
function bindGlobals(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;
  for (const child of node.namedChildren) {
    if (child.type !== 'identifier') continue;
    ctx.bindings.push({ scopeLocalId: scope, localName: child.text, targetQname: null, kind: 'global' });
  }
}

/**
 * `if isinstance(thing, Widget):` types `thing` inside the body, and only there.
 *
 * Python's equivalent of an `instanceof` guard, and the same reasoning: inside
 * the block the type is certain, and outside it the parameter may have no type
 * at all. The narrowed binding lives in a block scope over the consequence.
 */
function visitIf(node: Node, ctx: Context, input: ExtractInput): void {
  const body = field(node, 'consequence');
  const narrowing = isinstanceNarrowing(field(node, 'condition'));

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

function isinstanceNarrowing(condition: Node | null): { name: string; type: string } | null {
  if (!condition || condition.type !== 'call') return null;
  if (field(condition, 'function')?.text !== 'isinstance') return null;

  const args =
    field(condition, 'arguments') ?? condition.namedChildren.find((c) => c.type === 'argument_list');
  const [subject, type] = (args?.namedChildren ?? []).filter((c) => c.type !== 'comment');
  // `isinstance(x, (A, B))` asserts one of several: nothing certain to bind.
  if (!subject || !type || type.type !== 'identifier') return null;
  if (!/^[A-Z]/.test(type.text)) return null;

  if (subject.type === 'identifier') return { name: subject.text, type: type.text };
  const property = selfAttributeName(subject);
  return property ? { name: `self.${property}`, type: type.text } : null;
}

/**
 * An assignment to a module-level name: at the top level, or through `global`.
 *
 * Recorded on the file symbol whatever the right-hand side is, because the
 * resolver needs to know that the repository assigns this global at all, not
 * only what type it gives it. A `global store` that nothing in the module ever
 * assigns is filled in from outside, and a same-named method nearby is no
 * evidence about it; one assigned `make_store()` or `{}` is the repository's
 * own, and keeps the usual name rungs.
 */
function recordGlobalWrite(ctx: Context, target: Node, typed = false): void {
  // `a, b = ...`, `[a, *b] = ...` and `with f() as (a, b):` write each name
  // they list.
  if (DESTRUCTURING.includes(target.type)) {
    for (const child of target.namedChildren) if (child) recordGlobalWrite(ctx, child);
    return;
  }
  if (target.type === 'identifier') recordGlobalName(ctx, target.text, typed);
}

const DESTRUCTURING = [
  'pattern_list',
  'tuple_pattern',
  'list_pattern',
  'list_splat_pattern',
  'as_pattern_target',
  'tuple',
  'list',
  'parenthesized_expression',
];

/**
 * A write of `name`, if it is the module-level one. `typed` says the statement
 * also bound a type for it; every other write is one whose value the resolver
 * cannot read, and makes the global's type a matter of disagreement.
 */
function recordGlobalName(ctx: Context, name: string | null, typed = false): void {
  if (!name) return;
  const record = () => {
    ctx.globalWrites.add(name);
    if (!typed) ctx.untypedGlobalWrites.add(name);
  };
  // The nearest function decides, never an outer one: a nested function's
  // assignment is its own local whatever its parent declared global.
  let scope = ctx.scopes.find((s) => s.localId === ctx.scope);
  while (scope) {
    const id = scope.localId;
    if (ctx.bindings.some((b) => b.scopeLocalId === id && b.localName === name && b.kind === 'global')) {
      record();
      return;
    }
    if (scope.kind !== 'block') {
      if (scope.kind === 'file') record();
      return;
    }
    scope = ctx.scopes.find((s) => s.localId === scope!.parentLocalId);
  }
}

/**
 * Which scope an assignment's type belongs to.
 *
 * Normally the scope it is written in. But a name declared global in an
 * enclosing scope belongs to *that* scope -- otherwise the type lands on a block
 * that no other function can see, and the one place the repository states what
 * the global holds is the one place that cannot say so.
 */
function scopeForAssignment(ctx: Context, name: string): number | null {
  // Up through blocks to the nearest function, never past it: a nested def's
  // assignment is its own local whatever its parent declared global.
  let scope = ctx.scopes.find((s) => s.localId === ctx.scope);
  while (scope) {
    const id = scope.localId;
    if (ctx.bindings.some((b) => b.scopeLocalId === id && b.localName === name && b.kind === 'global'))
      return id;
    if (scope.kind !== 'block') break;
    scope = ctx.scopes.find((s) => s.localId === scope!.parentLocalId);
  }
  return ctx.scope;
}

/** The callee of a call, whose reference carries its resolution. */
function innerCallee(call: Node): Node | null {
  const callee = field(call, 'function');
  if (!callee) return null;
  if (callee.type === 'attribute') return field(callee, 'attribute');
  return callee.type === 'identifier' ? callee : null;
}

/** The attribute name in `self.x`, or null for anything else. */
function selfAttributeName(node: Node): string | null {
  if (node.type !== 'attribute') return null;
  const [object, attribute] = node.namedChildren;
  return object?.text === 'self' && attribute ? attribute.text : null;
}

/** The class a call constructs, by Python's capitalisation convention. */
function constructedType(node: Node | null): string | null {
  if (!node || node.type !== 'call') return null;
  const callee = field(node, 'function');
  if (!callee || (callee.type !== 'identifier' && callee.type !== 'attribute')) return null;
  const name = callee.text.split('.').pop()!;
  return /^[A-Z]/.test(name) ? name : null;
}

/** A nominal annotation: `x: Widget`, never `x: int` or `x: list[Widget]`. */
function annotatedType(node: Node): string | null {
  const annotation = field(node, 'type');
  const inner = annotation?.namedChildren[0] ?? null;
  if (!inner || inner.type !== 'identifier') return null;
  return /^[A-Z]/.test(inner.text) ? inner.text : null;
}

function visitCall(node: Node, ctx: Context): void {
  const callee = field(node, 'function');
  if (!callee) return;

  if (callee.type === 'identifier') {
    pushRef(ctx, node, callee, callee.text, null);
  } else if (callee.type === 'attribute') {
    const attribute = field(callee, 'attribute');
    const object = field(callee, 'object');
    // `get_doc(x).save()`: the receiver is another call, and what that call
    // returns is the only thing that says what this one is called on. Recorded
    // as the offset of the inner call's own reference.
    const inner = object?.type === 'call' ? innerCallee(object) : null;
    if (attribute) {
      pushRef(
        ctx,
        node,
        attribute,
        attribute.text,
        object?.text ?? null,
        inner ? { receiverRefOff: positionOf(inner).offStart } : {},
      );
    }
  }
}

function pushRef(
  ctx: Context,
  call: Node,
  at: Node,
  name: string,
  receiver: string | null,
  extra: Record<string, unknown> = {},
): void {
  const pos = positionOf(at);
  const args = argumentMeta(call).meta ?? {};
  const pending = ctx.assignTo;
  const assigns = pending && pending.off === call.startIndex ? { assigns: pending.name } : {};
  if (Object.keys(assigns).length > 0) ctx.assignTo = null;

  const meta = { ...args, ...assigns, ...extra };
  ctx.refs.push({
    scopeLocalId: ctx.scope,
    name,
    receiver,
    // A capitalised bare name in Python is conventionally a constructor.
    role: receiver === null && /^[A-Z]/.test(name) ? 'new' : 'call',
    line: pos.lineStart,
    col: pos.colStart,
    off: pos.offStart,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  });
}

function argumentMeta(call: Node): { meta: Record<string, unknown> } | Record<string, never> {
  const args = call.namedChildren.find((c) => c.type === 'argument_list');
  if (!args) return {};

  // The count is evidence even when no argument is a literal. A splat makes it
  // unknown, and an unknown count must filter nothing, so it goes unrecorded.
  const given = args.namedChildren.filter((a) => a.type !== 'comment');
  const splat = given.some((a) => a.type === 'list_splat' || a.type === 'dictionary_splat');
  const argc = splat ? {} : { argc: given.length };

  const values = given.map((a) => {
    if (a.type === 'string') {
      const interpolated = a.namedChildren.some((p) => p.type === 'interpolation');
      const first = a.namedChildren.find((p) => p.type === 'string_content');
      if (interpolated) return { kind: 'pattern', prefix: first?.text ?? '', raw: a.text.slice(0, 512) };
      return { kind: 'string', value: first?.text ?? '' };
    }
    if (a.type === 'integer') return { kind: 'int', value: Number(a.text) };
    if (a.type === 'lambda') return { kind: 'closure', line: a.startPosition.row + 1 };
    if (a.type === 'list') {
      return {
        kind: 'array',
        value: a.namedChildren.map(
          (e) => e.namedChildren.find((p) => p.type === 'string_content')?.text ?? e.text,
        ),
      };
    }
    return { kind: 'expr', value: a.text.slice(0, 512) };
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
