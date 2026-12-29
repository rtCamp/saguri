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

const COMMENT_TYPES = ['comment'] as const;

/** Declarations that open a class-like scope. */
const CLASS_LIKE: Record<string, string> = {
  class_declaration: 'class',
  interface_declaration: 'interface',
  trait_declaration: 'trait',
  enum_declaration: 'class',
};

/** Callable declarations that open a function scope. */
const CALLABLE: Record<string, string> = {
  function_definition: 'function',
  method_declaration: 'method',
};

const ANONYMOUS_CALLABLE = [
  'anonymous_function_creation_expression',
  'anonymous_function',
  'arrow_function',
] as const;

/** Expressions whose value is whatever the thing they call returns. */
const CALL_EXPRESSIONS = ['function_call_expression', 'member_call_expression', 'scoped_call_expression'];

class Context {
  readonly scopes: ExtractedScope[] = [];
  readonly symbols: ExtractedSymbol[] = [];
  readonly bindings: ExtractedBinding[] = [];
  readonly refs: ExtractedRef[] = [];
  readonly imports: ExtractedImport[] = [];
  readonly warnings: string[] = [];
  /** `use const` / `use function` bindings: never a class or namespace alias. */
  readonly memberImports = new Map<ExtractedBinding, 'const' | 'function'>();

  /** Stack of open scope local-ids; last is innermost. */
  readonly stack: number[] = [];
  /** Current namespace prefix, '' at file level. */
  namespace = '';
  /** Qualified name of the enclosing class-like declaration, if any. */
  container: string | null = null;
  /** Scope of that declaration: where a field's type belongs, since
   *  `$this->headers` means the same thing in every method of the class. */
  containerScope: number | null = null;
  /** Kind of that declaration: `self::` in a trait means the using class. */
  containerKind: string | null = null;
  /**
   * The local an assignment's right-hand side flows into, by source offset.
   *
   * `$carry10 = $s10->shiftRight(21)` types `$carry10` with whatever
   * `shiftRight` returns -- but only the resolver knows what that is, so the
   * call carries the name it assigns and the resolver joins the two up.
   */
  assignTo: { off: number; name: string } | null = null;
  /** `$this->config = $config`, a typed parameter: the property's type when nothing else states one. */
  readonly parameterFields: ExtractedBinding[] = [];
  /**
   * Properties each class assigns through `$this->name = ...`, by class. A
   * property's declared default is only its value while nothing reassigns it,
   * so a pass that reads defaults needs to know which ones are written.
   */
  readonly propertyWrites = new Map<string, Set<string>>();
  /**
   * The enclosing class's constants that list classes: `const MODULES = [
   * Foo::class, Bar::class ]`, by constant name, each entry the name node as
   * written.
   */
  classLists = new Map<string, Node[]>();
  /** Locals holding a class name as a string, for `new $class()`: `$cls = '\\App\\Page'`. */
  stringClasses = new Map<string, string>();
  /** The callable being visited, so its body can add facts to its symbol. */
  callable: { meta?: Record<string, unknown> } | null = null;
  /**
   * Loop variables that hold one of those classes in turn, while the loop body
   * is being visited: `foreach ( self::MODULES as $class_name ) { ... }`.
   */
  loopClasses = new Map<string, LoopClasses>();
  /** Global variables this file assigns: see recordGlobalWrite. */
  readonly globalWrites = new Set<string>();
  /** The subset written by a statement that states no type for the name. */
  readonly untypedGlobalWrites = new Set<string>();

  /** Per-file counter giving anonymous callables a stable discriminator.
   *  An ordinal, never a line number -- ids must survive edits. */
  anonymousCount = 0;
  /** The same, for `new class {}`. Separate so adding a closure does not
   *  renumber every anonymous class in the file, and vice versa. */
  anonymousClassCount = 0;

  #nextScopeId = 0;

  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }

  get scope(): number | null {
    return this.stack.at(-1) ?? null;
  }

  openScope(kind: ScopeKind, name: string | null, node: Node): number {
    const localId = this.#nextScopeId++;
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

  addSymbol(symbol: ExtractedSymbol): void {
    this.symbols.push(symbol);
  }

  addRef(ref: ExtractedRef): void {
    this.refs.push(ref);
  }
}

/** `\Foo\Bar` and `Foo\Bar` both mean the same target; normalise the leading slash. */
function normaliseQualified(raw: string): string {
  return raw.replace(/^\\+/, '');
}

function qualify(namespace: string, name: string): string {
  return namespace ? `${namespace}\\${name}` : name;
}

/** A receiver on one line: `$this`, `->mailer` and `->send()` may each have their own. */
function receiverText(node: Node | null): string | null {
  return node ? node.text.replace(/\s*(\??->|::)\s*/g, '$1') : null;
}

const elementKey = (text: string) => text.replace(/\[[^\]]*\]/g, '[]');
const containerKey = (text: string) => text.replace(/\[[^\]]*\]$/, '');

/**
 * `$GLOBALS['wpdb']` reads the global `$wpdb`, exactly as `global $wpdb;` does.
 *
 * Recorded as the global's variable name so the resolver can type it the way
 * it types a `global` declaration -- or, when nothing in the repository says
 * what the global holds, decline to guess. Read as a container access it was
 * neither: `$GLOBALS` has no binding, so the member fell through to the name
 * rungs and reached whichever same-named method was nearest.
 */
const globalKey = (text: string): string | null => {
  const match = /^\$GLOBALS\[\s*(['"])([A-Za-z_\x80-￿][A-Za-z0-9_\x80-￿]*)\1\s*\]$/.exec(text);
  return match ? `$${match[2]}` : null;
};

export function extractPhp(input: ExtractInput): ExtractResult {
  const ctx = new Context(input.source);
  const fileScope = ctx.openScope('file', input.path, input.root);

  // A symbol for the file itself.
  //
  // Without it, anything written at top level has no enclosing symbol and
  // produces no edges at all -- which in WordPress means every `add_action` in
  // a plugin or theme bootstrap, the single most important registration site
  // in the ecosystem. Measured: 1131 of 1636 registrations in WordPress core
  // are top level.
  const pos = positionOf(input.root);
  ctx.addSymbol({
    scopeLocalId: null,
    kind: 'file',
    name: input.path.split('/').pop() ?? input.path,
    qname: input.path,
    opensScopeLocalId: fileScope,
    ...pos,
  });

  visitChildren(input.root, ctx, input);
  ctx.closeScope();
  const stated = new Set(ctx.bindings.map((b) => `${b.scopeLocalId} ${b.localName}`));
  ctx.bindings.push(...ctx.parameterFields.filter((b) => !stated.has(`${b.scopeLocalId} ${b.localName}`)));
  for (const symbol of ctx.symbols) {
    const written = ctx.propertyWrites.get(symbol.qname);
    if (written && symbol.kind !== 'property') symbol.meta = { ...symbol.meta, assigns: [...written].sort() };
  }
  if (ctx.globalWrites.size > 0) {
    const file = ctx.symbols[0]!;
    file.meta = { ...file.meta, globalWrites: [...ctx.globalWrites].sort() };
  }
  if (ctx.untypedGlobalWrites.size > 0) {
    const file = ctx.symbols[0]!;
    file.meta = { ...file.meta, untypedGlobalWrites: [...ctx.untypedGlobalWrites].sort() };
  }
  for (const ref of ctx.refs)
    if (ref.name === 'spl_autoload_register')
      ref.meta = {
        ...ref.meta,
        class_loading: {
          classification: 'partial_runtime',
          unresolved: true,
          callback: ref.meta?.args,
          candidates: [],
        },
      };

  return {
    scopes: ctx.scopes,
    symbols: ctx.symbols,
    bindings: ctx.bindings,
    refs: ctx.refs,
    imports: ctx.imports,
    ...(ctx.warnings.length > 0 ? { warnings: ctx.warnings } : {}),
  };
}

function visitChildren(node: Node, ctx: Context, input: ExtractInput): void {
  for (const child of node.namedChildren) visit(child, ctx, input);
}

function visit(node: Node, ctx: Context, input: ExtractInput): void {
  switch (node.type) {
    case 'namespace_definition':
      return visitNamespace(node, ctx, input);
    case 'namespace_use_declaration':
      return visitUse(node, ctx);
    case 'class_declaration':
    case 'interface_declaration':
    case 'trait_declaration':
    case 'enum_declaration':
      return visitClassLike(node, ctx, input);
    case 'function_definition':
    case 'method_declaration':
      return visitCallable(node, ctx, input);
    case 'anonymous_function_creation_expression':
    case 'anonymous_function':
    case 'arrow_function':
      return visitAnonymous(node, ctx, input);
    case 'property_declaration':
      return visitProperty(node, ctx, input);
    case 'const_declaration':
      return visitConst(node, ctx, input);
    case 'enum_case':
      return visitEnumCase(node, ctx, input);
    case 'use_declaration':
      // `use SomeTrait;` inside a class body -- a composition edge.
      return visitTraitUse(node, ctx);
    case 'function_call_expression':
      visitFunctionCall(node, ctx);
      passedClassLists(node, ctx);
      break;
    case 'member_call_expression':
    case 'scoped_call_expression':
      visitMethodCall(node, ctx);
      passedClassLists(node, ctx);
      break;
    case 'array_creation_expression':
      // A callable stored for later (`'item' => array( $this, 'process_post' )`).
      // One inside a call's arguments, at any depth (`register_rest_route( ..., [
      // 'callback' => [ $this, 'm' ] ] )`), is handed to that call: the method
      // is named here, not called.
      callableArrayRef(node, ctx, insideArguments(node) ? 'read' : 'call');
      break;
    case 'class_constant_access_expression': {
      // `Foo::class` names a class without constructing it.
      const named = classReference(node, ctx);
      const pos = positionOf(node);
      if (named)
        ctx.addRef({
          scopeLocalId: ctx.scope,
          name: named.split('\\').pop()!,
          receiver: null,
          role: 'read',
          line: pos.lineStart,
          col: pos.colStart,
          off: pos.offStart,
          qualified: named,
        });
      break;
    }
    case 'return_statement': {
      const value = node.namedChildren[0];
      const classes = value?.type === 'array_creation_expression' ? onlyClassNames(value) : [];
      if (classes.length > 0) classListRefs(classes, ctx, 'return');
      if (value?.type === 'array_creation_expression') {
        recordReturnedKeys(value, ctx);
        recordReturnedRows(value, ctx);
      }
      break;
    }
    case 'object_creation_expression':
      // An anonymous class owns its body: it opens a scope, and returns rather
      // than falling through to the generic descent below.
      if (anonymousClassBody(node)) return visitAnonymousClass(node, ctx, input);
      visitObjectCreation(node, ctx);
      break;
    case 'catch_clause':
      bindCatch(node, ctx);
      break;
    case 'assignment_expression':
      recordPropertyWrite(node, ctx);
      bindAssignment(node, ctx);
      break;
    case 'foreach_statement':
      // At file level the loop variables are globals like any other, and the
      // loop is what writes them: `foreach ( $plugins as $plugin )`.
      for (const child of node.namedChildren.slice(1)) {
        if (!child || !FOREACH_TARGETS.includes(child.type)) continue;
        for (const target of writtenTargets(child)) recordGlobalWrite(target, ctx);
      }
      return visitForeach(node, ctx, input);
    case 'reference_assignment_expression':
    case 'augmented_assignment_expression': {
      if (node.type === 'augmented_assignment_expression') recordPropertyWrite(node, ctx);
      // `$plug =& $this` and `$log .= ...` state no type, but they do write.
      const left = field(node, 'left');
      if (left) recordGlobalWrite(left, ctx);
      break;
    }
    case 'update_expression': {
      // `$i++` and `--$i` write too.
      const argument = field(node, 'argument');
      if (argument) recordGlobalWrite(argument, ctx);
      break;
    }
    case 'if_statement':
      return visitIf(node, ctx, input);
    case 'global_declaration':
      bindGlobals(node, ctx);
      break;
    case 'require_expression':
    case 'require_once_expression':
    case 'include_expression':
    case 'include_once_expression':
      visitInclude(node, ctx);
      break;
    default:
      break;
  }
  visitChildren(node, ctx, input);
}

function visitNamespace(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name') ?? '';
  const previous = ctx.namespace;
  ctx.namespace = normaliseQualified(name);

  // `namespace X;` (no braces) applies to the rest of the file; `namespace X {}`
  // scopes to the block. Both are modelled as a namespace scope.
  ctx.openScope('namespace', ctx.namespace || null, node);
  visitChildren(node, ctx, input);
  ctx.closeScope();

  const hasBody = node.namedChildren.some(
    (c) => c.type === 'compound_statement' || c.type === 'declaration_list',
  );
  if (hasBody) ctx.namespace = previous;
}

function visitUse(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;

  // `use const` / `use function`: the keyword sits on the declaration in the
  // WASM grammar and on each clause in the native one.
  const memberKind = (n: Node) =>
    n.children.find((c) => c.type === 'const' || c.type === 'function')?.type as
      | 'const'
      | 'function'
      | undefined;
  const declared = memberKind(node);
  // `use Lib\{A, B as C}`: each group member is relative to the declaration's
  // prefix. The WASM grammar calls them group clauses, the native one use clauses.
  const group = node.namedChildren.find((c) => c.type === 'namespace_use_group');
  const prefix = group ? (node.namedChildren.find((c) => c.type === 'namespace_name')?.text ?? '') : '';
  const clauses = group ? group.namedChildren : node.namedChildren;
  for (const clause of clauses) {
    if (clause.type !== 'namespace_use_clause' && clause.type !== 'namespace_use_group_clause') continue;
    const member = declared ?? memberKind(clause);

    const target = clause.namedChildren.find(
      (c) => c.type === 'qualified_name' || c.type === 'namespace_name' || c.type === 'name',
    );
    if (!target) continue;

    const qname = normaliseQualified(prefix ? `${prefix}\\${target.text}` : target.text);
    const alias = clause.namedChildren.find((c) => c.type === 'namespace_aliasing_clause');
    const localName =
      fieldText(clause, 'alias') ??
      (alias
        ? (alias.namedChildren.find((c) => c.type === 'name')?.text ?? qname.split('\\').pop()!)
        : qname.split('\\').pop()!);

    // PHP has no separate module path: `use App\Models\User` names the target
    // and its origin at once, so the namespace prefix is the source.
    const namespacePrefix = qname.split('\\').slice(0, -1).join('\\');
    const binding: ExtractedBinding = {
      scopeLocalId: scope,
      localName,
      targetQname: qname,
      kind: 'use',
      ...(namespacePrefix ? { sourceModule: namespacePrefix } : {}),
    };
    ctx.bindings.push(binding);
    if (member) ctx.memberImports.set(binding, member);
    ctx.imports.push({
      specifier: qname,
      scopeLocalId: scope,
      line: positionOf(clause).lineStart,
      kind: 'use',
    });
  }
}

/**
 * What a loop variable holds in turn. `lateBound` when the list was read
 * through `static::`: a subclass that redeclares the constant replaces it, and
 * the resolver adds the subclass's classes (see listingRefs).
 */
interface LoopClasses {
  classes: Node[];
  source: string;
  lateBound?: { constant: string; owner: string };
}

function visitClassLike(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  if (!name) return;

  const qname = qualify(ctx.namespace, name);
  const pos = positionOf(node);
  const kind = CLASS_LIKE[node.type] ?? 'class';
  const outer = ctx.scope;

  const previousContainer = ctx.container;
  const previousContainerScope = ctx.containerScope;
  const previousContainerKind = ctx.containerKind;
  ctx.container = qname;
  ctx.containerKind = kind;
  const opened = ctx.openScope('class', name, node);
  ctx.containerScope = opened;
  ctx.addSymbol({
    scopeLocalId: outer,
    kind,
    name,
    qname,
    opensScopeLocalId: opened,
    ...pos,
    ...docOf(node, input),
    ...signatureOf(node, input),
  });

  // extends / implements are emitted inside the class scope so they attribute
  // to the class symbol. Emitting them in the enclosing scope attaches them to
  // a scope no symbol owns, and the edges vanish.
  pushBaseRefs(node, ctx);
  // Bind `self`/`static` so M2 can resolve them without a special case.
  bindSelf(ctx, qname, node);
  const previousLists = ctx.classLists;
  ctx.classLists = classListConstants(node);
  listingRefs(node, ctx);
  visitChildren(node, ctx, input);
  ctx.classLists = previousLists;
  ctx.closeScope();
  ctx.container = previousContainer;
  ctx.containerScope = previousContainerScope;
  ctx.containerKind = previousContainerKind;
}

function visitTraitUse(node: Node, ctx: Context): void {
  for (const child of node.namedChildren) {
    if (child.type !== 'name' && child.type !== 'qualified_name') continue;
    pushTypeRef(ctx, child, 'implements');
  }
}

/**
 * The fully qualified class a class name means, when the file alone says so. A
 * function name with a `\` in it follows the same rules.
 *
 * Fully qualified (`\Foo\Bar`) as written; a prefix that is an imported name
 * expands through the import; otherwise, inside a namespace, relative to that
 * namespace. Null for a bare imported name, which its binding answers, and
 * outside any namespace, where the resolver decides.
 */
function qualifiedClassName(ctx: Context, text: string): string | null {
  if (text.startsWith('\\')) return normaliseQualified(text);
  const [head, ...rest] = text.split('\\');
  // Only an import in force here: each namespace block has its own.
  const imported = ctx.bindings.find(
    (b) => b.kind === 'use' && b.localName === head && ctx.stack.includes(b.scopeLocalId),
  );
  // `Mods\One` under `use Vendor\Modules as Mods` is `Vendor\Modules\One`. A
  // bare imported name is the import binding's to answer, as before.
  if (imported)
    return rest.length > 0 && imported.targetQname ? [imported.targetQname, ...rest].join('\\') : null;
  if (!ctx.namespace || text.startsWith('namespace\\')) return null;
  return qualify(ctx.namespace, text);
}

/** The same, and a name with a `\` in it is always complete enough to keep. */
function writtenClass(ctx: Context, text: string): string | null {
  return qualifiedClassName(ctx, text) ?? (text.includes('\\') ? normaliseQualified(text) : null);
}

/**
 * A class named as a parent, an interface, or a trait.
 *
 * PHP resolves a class name it was not told to import against the current
 * namespace, with no fallback: `class Example extends Base` in `App\Types`
 * means `App\Types\Base`, whatever other `Base` exists. Recording only the bare
 * name left the resolver guessing between them, and the plugin-skeleton layout
 * -- `Post_Types\Base` and `Taxonomies\Base`, each extended by its sibling
 * files -- guessed wrong. The class hierarchy is what inherited members and
 * override dispatch both walk, so a wrong parent misroutes both. A name whose
 * first segment is imported is the import's to answer, and outside a namespace
 * the bare name is left to the resolver as before.
 */
function pushTypeRef(ctx: Context, node: Node, role: 'extends' | 'implements'): void {
  const pos = positionOf(node);
  const text = node.text;
  const qualified = writtenClass(ctx, text);
  ctx.addRef({
    scopeLocalId: ctx.scope,
    name: text.split('\\').pop()!,
    receiver: null,
    role,
    line: pos.lineStart,
    col: pos.colStart,
    off: pos.offStart,
    ...(qualified ? { qualified } : {}),
  });
}

/** `extends` / `implements` / `use Trait` of a class-like declaration.
 *  Emitted inside the class scope so they attribute to the class symbol. */
function pushBaseRefs(node: Node, ctx: Context): void {
  for (const child of node.namedChildren) {
    if (child.type === 'base_clause') {
      for (const base of child.namedChildren) {
        if (base.type !== 'name' && base.type !== 'qualified_name') continue;
        pushTypeRef(ctx, base, 'extends');
      }
    }
    if (child.type === 'class_interface_clause') {
      for (const iface of child.namedChildren) {
        if (iface.type !== 'name' && iface.type !== 'qualified_name') continue;
        pushTypeRef(ctx, iface, 'implements');
      }
    }
  }
}

/**
 * `self`, `static`, `$this` -- and `parent`, when there is a base class.
 *
 * `parent::run()` is as precisely typed as `$this->run()` and was resolving by
 * bare name, which on WordPress core means the first `run` the ladder finds.
 *
 * `$this` and `static` are bound as `this`: they name the object's runtime
 * class, so a call on them can land in a subclass's override. `self` and
 * `parent` name one class, and a call on them cannot.
 */
function bindSelf(ctx: Context, qname: string, node: Node): void {
  const scope = ctx.scope;
  if (scope === null) return;
  for (const alias of ['self', 'static', '$this']) {
    const kind = alias === 'self' ? 'self' : 'this';
    ctx.bindings.push({ scopeLocalId: scope, localName: alias, targetQname: qname, kind });
  }

  const base = node.namedChildren.find((c) => c.type === 'base_clause');
  const parent = base?.namedChildren.find((c) => c.type === 'name' || c.type === 'qualified_name');
  if (parent) {
    ctx.bindings.push({
      scopeLocalId: scope,
      localName: 'parent',
      targetQname: qualifiedClassName(ctx, parent.text) ?? normaliseQualified(parent.text),
      kind: 'parent',
    });
  }
}

/** What the hierarchy and framework packs need to know about a method. */
function methodFacts(node: Node, name: string, returnType: Node | null, doc: string | undefined) {
  // A constructor runs when its
  // class (or a subclass without one) is constructed, and a private method is
  // never overridden, so a call to it cannot dispatch anywhere else.
  const constructor = name.toLowerCase() === '__construct';
  const isPrivate = node.namedChildren.some((c) => c.type === 'visibility_modifier' && c.text === 'private');
  // Protected is recorded too: a framework that exposes only public methods
  // (WP-CLI subcommands, for one) must be able to tell them apart.
  const isProtected = node.namedChildren.some(
    (c) => c.type === 'visibility_modifier' && c.text === 'protected',
  );
  const isStatic = node.namedChildren.some((c) => c.type === 'static_modifier');
  const returnsSelf = /^\??(self|static|\$this)$/i.test(
    returnType?.text ?? /@return\s+([^\s*]+)/.exec(doc ?? '')?.[1] ?? '',
  );
  return {
    ...(returnsSelf ? { returnsSelf } : {}),
    ...(constructor ? { initializer: true } : {}),
    ...(isPrivate ? { visibility: 'private' } : isProtected ? { visibility: 'protected' } : {}),
    ...(isStatic ? { static: true } : {}),
  };
}

function visitCallable(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  if (!name) return;

  const isMethod = node.type === 'method_declaration';
  const qname = isMethod && ctx.container ? `${ctx.container}::${name}` : qualify(ctx.namespace, name);

  const pos = positionOf(node);
  const outer = ctx.scope;
  const returnType = returnTypeNode(node);
  const opened = ctx.openScope('function', name, node);
  const doc = docOf(node, input).doc;
  const facts = isMethod ? methodFacts(node, name, returnType, doc) : {};
  const arity = arityOf(node).meta;
  ctx.addSymbol({
    scopeLocalId: outer,
    kind: CALLABLE[node.type] ?? 'function',
    name,
    qname,
    opensScopeLocalId: opened,
    ...pos,
    ...docOf(node, input),
    ...signatureOf(node, input),
    ...inlineOf(node, input),
    ...(arity || Object.keys(facts).length ? { meta: { ...(arity ?? {}), ...facts } } : {}),
  });
  const callable = ctx.callable;
  ctx.callable = ctx.symbols.at(-1) as { meta?: Record<string, unknown> };

  // Declared return type, inside the function scope so it attributes here.
  if (returnType) pushReturnTypeRef(ctx, returnType);
  else pushDocReturnTypeRef(ctx, doc, node);
  bindParameters(node, ctx, doc);
  bindDocVariables(ctx, doc);
  // A named function has its own variables: nothing a loop outside bound.
  const loops = ctx.loopClasses;
  const strings = ctx.stringClasses;
  ctx.loopClasses = new Map();
  ctx.stringClasses = new Map();
  visitChildren(node, ctx, input);
  ctx.loopClasses = loops;
  ctx.stringClasses = strings;
  ctx.callable = callable;
  ctx.closeScope();
}

/** Local and container-element types stated in a callable's docblock. */
function bindDocVariables(ctx: Context, doc: string | undefined): void {
  const scope = ctx.scope;
  if (scope === null || !doc) return;
  const re = /@var\s+([A-Za-z_\\][A-Za-z0-9_\\]*)(\[\])?\s+(\$[A-Za-z_][A-Za-z0-9_]*)/g;
  for (const match of doc.matchAll(re)) {
    const [, rawType, array, name] = match;
    if (!rawType || !name) continue;
    const type = normaliseQualified(rawType);
    if (NON_NOMINAL_TYPES.has(type.toLowerCase())) continue;
    ctx.bindings.push({
      scopeLocalId: scope,
      localName: `${name}${array ? '[]' : ''}`,
      targetQname: type,
      kind: 'assign',
    });
  }
}

function visitAnonymous(node: Node, ctx: Context, input: ExtractInput): void {
  const ordinal = ctx.anonymousCount++;
  // The path is part of the name: a closure has no name of its own, so without
  // it the Nth closure of every file collides on the same symbol id, and one
  // file silently takes ownership of another's. The path is stable under edits,
  // which is what the id contract requires.
  const base = ctx.container ?? qualify(ctx.namespace, '');
  const qname = `${input.path}:${base}{closure#${ordinal}}`;
  const pos = positionOf(node);

  const outer = ctx.scope;
  const opened = ctx.openScope('function', null, node);
  ctx.addSymbol({
    scopeLocalId: outer,
    kind: 'function',
    name: `{closure}`,
    qname,
    discriminator: String(ordinal),
    opensScopeLocalId: opened,
    ...pos,
    ...inlineOf(node, input),
    meta: { anonymous: true, ...(arityOf(node).meta ?? {}) },
  });
  bindParameters(node, ctx);
  const loops = ctx.loopClasses;
  ctx.loopClasses = closureLoopClasses(node, loops);
  visitChildren(node, ctx, input);
  ctx.loopClasses = loops;
  ctx.closeScope();
}

/**
 * The loop variables a closure still sees. An arrow function captures the
 * enclosing variables by value; a `function () use ( $c )` only the ones it
 * names. A parameter of the same name shadows either way.
 */
function closureLoopClasses(node: Node, outer: Context['loopClasses']): Context['loopClasses'] {
  if (outer.size === 0) return outer;
  const params = new Set(
    (field(node, 'parameters')?.namedChildren ?? [])
      .map((param) => field(param, 'name')?.text)
      .filter((name): name is string => !!name),
  );
  const captured =
    node.type === 'arrow_function'
      ? null
      : new Set(
          (node.namedChildren.find((c) => c.type === 'anonymous_function_use_clause')?.namedChildren ?? [])
            .map((c) => (c.type === 'by_ref' ? c.namedChildren[0] : c)?.text)
            .filter((name): name is string => !!name),
        );
  return new Map(
    [...outer].filter(([name]) => !params.has(name) && (captured === null || captured.has(name))),
  );
}

/**
 * PHP type names that name no declaration.
 *
 * Same reason as the JS list: a binding naming a type the index cannot find is
 * read as pointing outside the index, and `int` or `mixed` would then take a
 * member call off the name rungs for no reason. `self`, `static` and `parent`
 * are excluded here because the pack already binds those separately, with the
 * enclosing class as the target.
 */
const NON_NOMINAL_TYPES = new Set([
  'string',
  'int',
  'float',
  'bool',
  'array',
  'object',
  'mixed',
  'callable',
  'iterable',
  'void',
  'null',
  'false',
  'true',
  'never',
]);

/**
 * How many arguments this declaration can be called with.
 *
 * A tie-breaker for the name rungs, and the one piece of evidence that
 * separates WordPress's `wp-admin/includes/noop.php` stubs from the real
 * functions. `function __() {}` and `function __( $text, $domain = 'default' )`
 * are two declarations of one name, and `__( 'Save' )` can only mean the
 * second: the eight stubs in that file were making the most-called functions in
 * WordPress ambiguous, and the ladder picked between them by symbol id.
 *
 * `max: null` means unbounded. PHP tolerates extra arguments to a user-defined
 * function, so a body that reads `func_get_args()` accepts any number however
 * few parameters it declares -- 17 files in WordPress core do this, and
 * excluding them on a declared count would have been a false answer rather than
 * a missing one.
 */
function arityOf(
  node: Node,
): { meta: { arity: { min: number; max: number | null } } } | Record<string, never> {
  const params = field(node, 'parameters') ?? node.namedChildren.find((c) => c.type === 'formal_parameters');
  if (!params) return {};

  let min = 0;
  let max: number | null = 0;
  for (const param of params.namedChildren) {
    if (param.type === 'variadic_parameter') {
      max = null;
      continue;
    }
    if (param.type !== 'simple_parameter' && param.type !== 'property_promotion_parameter') continue;
    if (max !== null) max += 1;
    if (!hasDefault(param)) min += 1;
  }

  const body = node.namedChildren.find((c) => c.type === 'compound_statement');
  if (body && /\bfunc_(get_args|num_args)\b/.test(body.text)) max = null;

  return { meta: { arity: { min, max } } };
}

/** A parameter with a default value: anything written after the variable name. */
function hasDefault(param: Node): boolean {
  const at = param.namedChildren.findIndex((c) => c.type === 'variable_name');
  return at >= 0 && at < param.namedChildren.length - 1;
}

function bindParameters(node: Node, ctx: Context, doc?: string): void {
  const scope = ctx.scope;
  if (scope === null) return;
  // `@param ParagonIE_Sodium_Core32_Int64 $x` -- how PHP 5 code states a
  // parameter type, and sodium_compat states every one of them this way.
  const documented = docParamTypes(doc);
  const params = field(node, 'parameters') ?? node.namedChildren.find((c) => c.type === 'formal_parameters');
  if (!params) return;

  for (const param of params.namedChildren) {
    const nameNode = field(param, 'name') ?? param.namedChildren.find((c) => c.type === 'variable_name');
    if (!nameNode) continue;
    const typeNode = field(param, 'type');
    const typeName = typeNode ? normaliseQualified(stripNullable(typeNode.text)) : null;
    const nominal =
      (typeName && !NON_NOMINAL_TYPES.has(typeName.toLowerCase()) ? typeName : null) ??
      documented.get(nameNode.text) ??
      null;
    ctx.bindings.push({
      scopeLocalId: scope,
      localName: nameNode.text,
      targetQname: nominal,
      kind: 'param',
    });

    // `public function __construct(private Logger $log)` declares a property as
    // well as a parameter, and `$this->log` is how the rest of the class says it.
    if (param.type === 'property_promotion_parameter' && nominal && ctx.containerScope !== null) {
      ctx.bindings.push({
        scopeLocalId: ctx.containerScope,
        localName: `$this->${nameNode.text.replace(/^\$/, '')}`,
        targetQname: nominal,
        kind: 'field',
      });
    }
  }
}

/**
 * `catch (Exception $e)` types `$e`.
 *
 * The type is written right there at the call site, which makes this the
 * cheapest receiver type in the language -- and the one that stops
 * `$e->getMessage()` hunting for any `getMessage` in the repository. On
 * WordPress core that hunt found `AiClient\Results\DTO\Candidate::getMessage`,
 * an unrelated class in a bundled dependency, twice.
 *
 * PHP scopes variables to the function, not the block, so the binding belongs
 * to the enclosing scope rather than to the catch body.
 *
 * A union -- `catch (RuntimeException | LogicException $x)` -- binds the name
 * with no type. Picking the first arm would be a guess, and the point of typing
 * the receiver is to stop guessing; an untyped binding still records that `$x`
 * is a local, which is what keeps it off the name rungs.
 */
function bindCatch(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;
  const nameNode = field(node, 'name');
  if (!nameNode) return; // PHP 8 allows `catch (Exception)` with no variable.
  const typeText = field(node, 'type')?.text?.trim();
  const single = typeText && !typeText.includes('|') ? normaliseQualified(typeText) : null;
  ctx.bindings.push({
    scopeLocalId: scope,
    localName: nameNode.text,
    targetQname: single,
    kind: 'catch',
  });
}

/**
 * `$errors = new WP_Error()` types `$errors`.
 *
 * The most common way a type is stated in PHP outside a signature, and until now
 * the resolver saw only a bare `add` at `$errors->add(...)` -- one of nine
 * classes in WordPress core that declare it. A `new` is the only right-hand side
 * read: it names its class outright, and anything else is a guess.
 *
 * `$this->headers = new Foo()` is recorded against the *class* scope, not the
 * method it was written in, because `$this->headers` means the same thing in
 * every method of the class. The receiver is stored as written -- the ladder
 * matches receivers textually, so `$this->headers->getAll()` finds it.
 *
 * A name assigned two different types in one scope is left untyped by the
 * resolver rather than resolved to whichever came first.
 */
/** `$this->name = ...` (or `.=` and friends) inside a class: the property is not just its default. */
function recordPropertyWrite(node: Node, ctx: Context): void {
  const property = thisProperty(field(node, 'left'));
  if (!property || !ctx.container) return;
  const written = ctx.propertyWrites.get(ctx.container) ?? new Set<string>();
  written.add(property);
  ctx.propertyWrites.set(ctx.container, written);
}

/** The property name in `$this->name`, or null for anything else. */
function thisProperty(node: Node | null): string | null {
  if (node?.type !== 'member_access_expression') return null;
  const object = field(node, 'object');
  const name = field(node, 'name');
  return object?.type === 'variable_name' && object.text === '$this' && name?.type === 'name'
    ? name.text
    : null;
}

/** `$this->mailer = $mailer`: the field is what the parameter was declared as. */
function bindParameterField(left: Node, right: Node, ctx: Context): void {
  if (right.type === 'variable_name' && ctx.containerScope !== null && /^\$this->\w+$/.test(left.text)) {
    const parameter = ctx.bindings.findLast(
      (b) => b.scopeLocalId === ctx.scope && b.kind === 'param' && b.localName === right.text,
    );
    if (parameter?.targetQname) {
      ctx.parameterFields.push({
        scopeLocalId: ctx.containerScope,
        localName: left.text,
        targetQname: parameter.targetQname,
        kind: 'field',
      });
    }
  }
}

function bindAssignment(node: Node, ctx: Context): void {
  const left = field(node, 'left');
  const right = field(node, 'right');
  if (!left || !right) return;

  // `$x = something()`: the call is visited next, and records that its result
  // becomes `$x`. What it returns is a question only the resolver can answer.
  if (CALL_EXPRESSIONS.includes(right.type) && left.type === 'variable_name') {
    ctx.assignTo = { off: right.startIndex, name: left.text };
  }

  if (left.type === 'variable_name') {
    const named = classNameString(right);
    if (named) ctx.stringClasses.set(left.text, named);
    else ctx.stringClasses.delete(left.text);
  }
  const created =
    right.type === 'object_creation_expression' && right.namedChildren[0]?.type === 'variable_name'
      ? (ctx.stringClasses.get(right.namedChildren[0]!.text) ?? null)
      : null;
  const type = newlyCreatedType(right) ?? created;
  // `$GLOBALS['plug'] = ...` counts as a write of `$plug`, but states no type
  // for it: a binding named `$plug` in this scope would merge with the local
  // of that name, which is a different variable. Its element binding below is
  // what types `$GLOBALS['plug']->boot()` in the same scope, as before. Only a
  // plain `$x = new Foo()` binds a type the resolver reads for the global.
  recordGlobalWrite(left, ctx, type !== null && left.type === 'variable_name');
  if (!type) {
    bindParameterField(left, right, ctx);
    return;
  }

  if (left.text.includes('[') && ctx.scope !== null) {
    const element = receiverText(left);
    if (element) {
      // An assignment states the type of this element, not every element in a
      // heterogeneous PHP array. Only an explicit `@var T[]` gets the generic
      // `[]` key.
      ctx.bindings.push({ scopeLocalId: ctx.scope, localName: element, targetQname: type, kind: 'assign' });
      return;
    }
  }

  if (left.type === 'variable_name') {
    const scope = scopeForAssignment(ctx, left.text);
    if (scope === null) return;
    ctx.bindings.push({ scopeLocalId: scope, localName: left.text, targetQname: type, kind: 'assign' });
    return;
  }

  // `$this->prop = new Foo()`, in whatever method it is written in.
  if (left.type === 'member_access_expression' && ctx.containerScope !== null) {
    const object = field(left, 'object');
    const name = field(left, 'name');
    if (object?.text === '$this' && name) {
      ctx.bindings.push({
        scopeLocalId: ctx.containerScope,
        localName: `$this->${name.text}`,
        targetQname: type,
        kind: 'field',
      });
    }
  }
}

/**
 * `global $wp_styles;` says this name is not a local.
 *
 * On its own it states no type -- but somewhere in the repository a function
 * that also declares it global assigns `new WP_Styles()` to it, and the resolver
 * carries that across. `$wp_styles->reset()` in script-loader.php is one of six
 * classes in WordPress core declaring `reset`, and the global is how you know
 * which.
 */
function bindGlobals(node: Node, ctx: Context): void {
  const scope = ctx.scope;
  if (scope === null) return;
  for (const child of node.namedChildren) {
    if (child.type !== 'variable_name') continue;
    ctx.bindings.push({ scopeLocalId: scope, localName: child.text, targetQname: null, kind: 'global' });
  }
}

/**
 * `if ( $x instanceof Foo ) { ... }` types `$x` inside the body.
 *
 * The one flow-sensitive rule here, and it is worth the exception because the
 * body of the guard is the only place the type is *certain*. WordPress's
 * WP_SimplePie_File holds a `$headers` that is a string, an array, or a
 * `WpOrg\Requests\Utility\CaseInsensitiveDictionary` depending on where you
 * look -- and it calls `$this->headers->getAll()` inside exactly this guard.
 * Typing the property class-wide from that line would be false everywhere else
 * in the class; typing it for the block is simply what the source says.
 *
 * The narrowed binding lives in a block scope over the body, so the nearest
 * binding wins inside it and the property's own type wins outside.
 */
function visitIf(node: Node, ctx: Context, input: ExtractInput): void {
  const body = field(node, 'body');
  const narrowing = instanceofNarrowing(field(node, 'condition'));

  for (const child of node.namedChildren) {
    // By position: web-tree-sitter hands out a fresh wrapper per access, so the
    // body node and the same child are never the same object.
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

/** The `$x instanceof Foo` a condition asserts, if that is all it asserts. */
function instanceofNarrowing(condition: Node | null): { name: string; type: string } | null {
  let node = condition;
  while (node && node.type === 'parenthesized_expression') node = node.namedChildren[0] ?? null;
  if (!node || node.type !== 'binary_expression') return null;

  const left = field(node, 'left');
  const right = field(node, 'right');
  if (!left || !right) return null;
  if (field(node, 'operator')?.text !== 'instanceof') return null;
  if (right.type !== 'name' && right.type !== 'qualified_name') return null;

  const name = receiverName(left);
  return name ? { name, type: normaliseQualified(right.text) } : null;
}

/** `$x` or `$this->prop`, written the way a receiver is written. */
function receiverName(node: Node): string | null {
  if (node.type === 'variable_name') return node.text;
  if (node.type === 'member_access_expression') {
    const object = field(node, 'object');
    const name = field(node, 'name');
    if (object?.text === '$this' && name) return `$this->${name.text}`;
  }
  return null;
}

/**
 * An assignment to a global variable: at file or namespace level, through a
 * `global` declaration, or through `$GLOBALS['name']`.
 *
 * Recorded on the file symbol whatever the right-hand side is, because the
 * resolver needs to know that the repository assigns this global at all, not
 * only what type it gives it. A `global $db;` that nothing here ever assigns is
 * filled in by the runtime, and a same-named method nearby is no evidence about
 * it; one assigned `Plug::instance()` or `$this` is the repository's own, and
 * keeps the usual name rungs.
 */
function recordGlobalWrite(left: Node, ctx: Context, typed = false): void {
  const record = (name: string) => {
    ctx.globalWrites.add(name);
    if (!typed) ctx.untypedGlobalWrites.add(name);
  };
  const viaGlobals = globalKey(left.text);
  if (viaGlobals) {
    record(viaGlobals);
    return;
  }
  // `[$a, $b] = ...` and `list($a, $b) = ...` write each name they list.
  if (left.type === 'list_literal' || left.type === 'array_creation_expression') {
    for (const child of writtenTargets(left)) recordGlobalWrite(child, ctx);
    return;
  }
  if (left.type !== 'variable_name') return;
  if (readsGlobal(ctx, left.text)) record(left.text);
}

/** What a `foreach` header can write: its value, or its key and value. */
const FOREACH_TARGETS = [
  'variable_name',
  'pair',
  'by_ref',
  'list_literal',
  'array_creation_expression',
  'subscript_expression',
];

/**
 * The variables a destructuring target or a loop header writes.
 *
 * Only whole variables: `[$a[$i], $o->p] = ...` writes an element and a
 * property, and `$a`, `$i` and `$o` are only read. `$GLOBALS['x']` comes back
 * as itself, for recordGlobalWrite to read as `$x`. A key inside a destructuring
 * list (`['k' => $v]`, `[$k => $v]`) is read; a `foreach` key is written.
 */
function writtenTargets(node: Node): Node[] {
  switch (node.type) {
    case 'variable_name':
      return [node];
    case 'subscript_expression':
      return globalKey(node.text) ? [node] : [];
    case 'by_ref':
    case 'pair':
      return node.namedChildren.flatMap((child) => (child ? writtenTargets(child) : []));
    case 'array_element_initializer': {
      // `[$k => $v]` in array syntax: the value side is the target.
      const value = node.namedChildren.at(-1);
      return value ? writtenTargets(value) : [];
    }
    case 'list_literal':
    case 'array_creation_expression':
      // The grammar flattens `list('k' => $v)` into siblings, so a key is the
      // named child a `=>` follows.
      return node.children.flatMap((child, i) =>
        !child?.isNamed || node.children[i + 1]?.type === '=>' ? [] : writtenTargets(child),
      );
    default:
      return [];
  }
}

function atGlobalLevel(ctx: Context): boolean {
  let scope = ctx.scopes.find((s) => s.localId === ctx.scope);
  while (scope?.kind === 'block') scope = ctx.scopes.find((s) => s.localId === scope!.parentLocalId);
  return scope?.kind === 'file' || scope?.kind === 'namespace';
}

/**
 * Whether `$name`, written here, is the global of that name.
 *
 * At file or namespace level every variable is; inside a function only one it
 * declares `global`. The search stops at the nearest function: a closure or a
 * nested function does not inherit its parent's `global` declarations, so its
 * `$db` parameter is a local whatever the enclosing function said.
 */
function readsGlobal(ctx: Context, name: string): boolean {
  let scope = ctx.scopes.find((s) => s.localId === ctx.scope);
  while (scope) {
    const id = scope.localId;
    if (ctx.bindings.some((b) => b.scopeLocalId === id && b.localName === name && b.kind === 'global'))
      return true;
    if (scope.kind !== 'block') return scope.kind === 'file' || scope.kind === 'namespace';
    scope = ctx.scopes.find((s) => s.localId === scope!.parentLocalId);
  }
  return false;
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
  // Up through blocks to the nearest function, never past it: a closure does
  // not inherit its parent's `global` declarations, so its `$db = new Foo()`
  // types its own `$db` and says nothing about the global.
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

/** The class a `new` expression names, or null for anything less certain. */
function newlyCreatedType(node: Node): string | null {
  if (node.type !== 'object_creation_expression') return null;
  const target = node.namedChildren.find((c) => c.type === 'name' || c.type === 'qualified_name');
  return target ? normaliseQualified(target.text) : null;
}

/**
 * A property's declared type, and its `@var` docblock.
 *
 * `private WP_Styles $styles;` is as good as a parameter type hint. WordPress is
 * mostly older than typed properties, so the docblock matters as much: the
 * `@var` line is how `$this->headers` says it holds a
 * `WpOrg\Requests\Utility\CaseInsensitiveDictionary`.
 *
 * A union or a nullable-with-more-than-one-arm is left untyped: picking an arm
 * is the guessing this is meant to replace.
 */
function propertyType(node: Node, doc: string | undefined): string | null {
  const declared =
    field(node, 'type') ??
    node.namedChildren.find((c) =>
      ['named_type', 'primitive_type', 'optional_type', 'union_type'].includes(c.type),
    );
  if (declared) {
    const text = stripNullable(declared.text);
    if (!text.includes('|') && !NON_NOMINAL_TYPES.has(text.toLowerCase())) return normaliseQualified(text);
  }

  if (!doc) return null;
  const match = /@var\s+([^\s*]+)/.exec(doc);
  if (!match) return null;
  const written = match[1]!.replace(/\[\]$/, '');
  const arms = written.split('|').filter((a) => a.toLowerCase() !== 'null');
  if (arms.length !== 1) return null;
  const type = stripNullable(arms[0]!);
  if (!type || NON_NOMINAL_TYPES.has(type.toLowerCase()) || !/^[\\\w]+$/.test(type)) return null;
  return normaliseQualified(type);
}

function stripNullable(text: string): string {
  return text.replace(/^\?/, '').trim();
}

function returnTypeNode(node: Node): Node | null {
  const explicit = field(node, 'return_type');
  if (explicit) return explicit;
  // The PHP grammar exposes the return type as a bare type node between the
  // parameter list and the body rather than a named field.
  const params = node.namedChildren.findIndex((c) => c.type === 'formal_parameters');
  if (params < 0) return null;
  const next = node.namedChildren[params + 1];
  if (!next) return null;
  return ['named_type', 'primitive_type', 'optional_type', 'union_type', 'qualified_name', 'name'].includes(
    next.type,
  )
    ? next
    : null;
}

function pushReturnTypeRef(ctx: Context, node: Node): void {
  const text = stripNullable(node.text);
  // Builtins carry no graph value.
  if (
    /^(void|int|string|bool|float|array|mixed|never|null|callable|iterable|object|static|self|false|true)$/i.test(
      text,
    )
  )
    return;
  const pos = positionOf(node);
  const qualified = writtenClass(ctx, text);
  ctx.addRef({
    scopeLocalId: ctx.scope,
    name: text.split('\\').pop()!,
    receiver: null,
    role: 'return-type',
    line: pos.lineStart,
    col: pos.colStart,
    off: pos.offStart,
    ...(qualified ? { qualified } : {}),
  });
}

/** `@param Type $name` lines of a docblock, as a map keyed by `$name`. */
function docParamTypes(doc: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!doc) return out;
  for (const match of doc.matchAll(/@param\s+([^\s*]+)\s+(\$[A-Za-z_][\w]*)/g)) {
    const type = singleNominalType(match[1]!);
    if (type) out.set(match[2]!, normaliseQualified(type));
  }
  return out;
}

/** One nominal type as written, or null for a union, a nullable pair, or a builtin. */
function singleNominalType(written: string): string | null {
  const arms = written
    .replace(/\[\]$/, '')
    .split('|')
    .filter((a) => a.toLowerCase() !== 'null');
  if (arms.length !== 1) return null;
  const type = stripNullable(arms[0]!);
  if (!type || !/^[\\\w]+$/.test(type) || NON_NOMINAL_TYPES.has(type.toLowerCase())) return null;
  if (/^(self|static|parent|mixed|object|callable|resource|iterable|array)$/i.test(type)) return null;
  return type;
}

/**
 * `@return ParagonIE_Sodium_Core32_Int64` when no return type is declared.
 *
 * sodium_compat is written for PHP 5 and declares no return types at all, so the
 * docblock is the only statement of what a method hands back -- and what it hands
 * back is what types the local the call is assigned to. Same rule as `@var` on a
 * property: a union or a nullable with more than one arm states nothing single.
 */
function pushDocReturnTypeRef(ctx: Context, doc: string | undefined, node: Node): void {
  if (!doc) return;
  const match = /@return\s+([^\s*]+)/.exec(doc);
  if (!match) return;

  const written = singleNominalType(match[1]!);
  if (!written) return;

  const pos = positionOf(node);
  const qualified = writtenClass(ctx, written);
  ctx.addRef({
    scopeLocalId: ctx.scope,
    name: written.split('\\').pop()!,
    receiver: null,
    role: 'return-type',
    line: pos.lineStart,
    col: pos.colStart,
    off: pos.offStart,
    ...(qualified ? { qualified } : {}),
    meta: { fromDoc: true },
  });
}

function visitProperty(node: Node, ctx: Context, input: ExtractInput): void {
  const doc = docOf(node, input).doc;
  const type = propertyType(node, doc);

  for (const element of node.namedChildren) {
    if (element.type !== 'property_element') continue;
    const variable = element.namedChildren.find((c) => c.type === 'variable_name');
    if (!variable) continue;

    if (type && ctx.containerScope !== null) {
      ctx.bindings.push({
        scopeLocalId: ctx.containerScope,
        localName: `$this->${variable.text.replace(/^\$/, '')}`,
        targetQname: type,
        kind: 'field',
      });
    }

    const bare = variable.text.replace(/^\$/, '');
    const qname = ctx.container ? `${ctx.container}::$${bare}` : qualify(ctx.namespace, `$${bare}`);
    // A plain string default is kept so a pass can read `$this->name` where
    // the class never reassigns it. Any other default is recorded as present
    // but unknown, so it still shadows a parent's literal.
    // The WASM grammar wraps the default in a `property_initializer`; the
    // native one puts the value directly after the variable.
    const written = element.namedChildren.find((c) => c.startIndex > variable.startIndex);
    const initial =
      written?.type === 'property_initializer' ? (written.namedChildren.at(-1) ?? null) : (written ?? null);
    const value = initial ? stringLiteral(initial) : null;
    const isStatic = node.namedChildren.some((c) => c.type === 'static_modifier');
    ctx.addSymbol({
      scopeLocalId: ctx.scope,
      kind: 'property',
      name: variable.text,
      qname,
      ...positionOf(element),
      ...docOf(node, input),
      ...(initial ? { meta: value !== null && !isStatic ? { value } : { default: true } } : {}),
    });
  }
}

function visitConst(node: Node, ctx: Context, input: ExtractInput): void {
  for (const element of node.namedChildren) {
    if (element.type !== 'const_element') continue;
    const nameNode = element.namedChildren.find((c) => c.type === 'name') ?? element.child(0);
    if (!nameNode) continue;

    const qname = ctx.container
      ? `${ctx.container}::${nameNode.text}`
      : qualify(ctx.namespace, nameNode.text);
    // A plain string value is kept so a framework pass can read
    // `add_action( self::HOOK, ... )` as the hook it names. Concatenations and
    // interpolations are not values anyone can state without evaluating code.
    const initial = element.namedChildren.at(-1);
    const value = initial && initial.startIndex !== nameNode.startIndex ? stringLiteral(initial) : null;
    ctx.addSymbol({
      scopeLocalId: ctx.scope,
      kind: 'constant',
      name: nameNode.text,
      qname,
      ...positionOf(element),
      ...docOf(node, input),
      ...(value !== null ? { meta: { value } } : {}),
    });
  }
}

function visitEnumCase(node: Node, ctx: Context, input: ExtractInput): void {
  const name = fieldText(node, 'name');
  if (!name) return;
  ctx.addSymbol({
    scopeLocalId: ctx.scope,
    kind: 'constant',
    name,
    qname: ctx.container ? `${ctx.container}::${name}` : qualify(ctx.namespace, name),
    ...positionOf(node),
    ...docOf(node, input),
    meta: { enumCase: true },
  });
}

function visitFunctionCall(node: Node, ctx: Context): void {
  const target = field(node, 'function');
  if (!target) return;

  // `$callable()` and `(expr)()` are dynamic; record nothing rather than guess.
  if (target.type !== 'name' && target.type !== 'qualified_name') return;

  const pos = positionOf(target);
  const raw = target.text;
  ctx.addRef({
    scopeLocalId: ctx.scope,
    name: raw.split('\\').pop()!,
    receiver: null,
    role: 'call',
    line: pos.lineStart,
    col: pos.colStart,
    off: pos.offStart,
    ...(raw.includes('\\') ? { qualified: qualifiedClassName(ctx, raw) ?? normaliseQualified(raw) } : {}),
    ...callMeta(node, ctx),
  });
}

/** The name a call expression calls. */
const calledName = (node: Node | null | undefined): Node | null =>
  node && CALL_EXPRESSIONS.includes(node.type) ? (field(node, 'name') ?? field(node, 'function')) : null;

/**
 * A global read either way: `$GLOBALS['db']->query()` anywhere, and a plain
 * `$db->query()` at file or namespace level, where every variable is global.
 */
function globalReceiverOf(node: Node | null, written: string | null, ctx: Context): string | null {
  if (!written) return null;
  const plain = node?.type === 'variable_name' && written !== '$this' && atGlobalLevel(ctx);
  return globalKey(written) ?? (plain ? written : null);
}

/**
 * `$class_name::instance()` over a list of classes calls it on each of them.
 * One meta for all: an assignment of the result flows from every one, and
 * differing return types then leave the local untyped, as they should.
 */
function callOnEach(node: Node, nameNode: Node, listed: LoopClasses, ctx: Context): void {
  const pos = positionOf(nameNode);
  const meta = callMeta(node, ctx, { classList: listed.source });
  for (const target of listed.classes) {
    const qualified = qualifiedClassName(ctx, target.text);
    ctx.addRef({
      scopeLocalId: ctx.scope,
      name: nameNode.text,
      receiver: qualified ? `\\${qualified}` : target.text,
      role: 'call',
      line: pos.lineStart,
      col: pos.colStart,
      off: pos.offStart,
      ...meta,
    });
  }
}

function visitMethodCall(node: Node, ctx: Context): void {
  const nameNode = field(node, 'name');
  if (!nameNode || (nameNode.type !== 'name' && nameNode.type !== 'qualified_name')) return;

  const receiverNode = field(node, 'object') ?? field(node, 'scope');
  const pos = positionOf(nameNode);
  // `$s0->addInt(1 << 20)->shiftRight(21)`: the receiver is another call, and
  // what it returns is the only thing that says what this one is called on.
  // Recorded as the offset of the inner call's own reference, which the resolver
  // can join to once that reference has an answer.
  // `( new Job() )->run()` is the same with a class in place of the call.
  const made =
    receiverNode?.type === 'parenthesized_expression' ? receiverNode.namedChildren[0] : receiverNode;
  const inner =
    made?.type === 'object_creation_expression' ? (made.namedChildren[0] ?? null) : calledName(made);
  // `shop()->cart->add()`: the property of what the inner call returns.
  const holder = receiverNode?.type === 'member_access_expression' ? field(receiverNode, 'object') : null;
  const holderCall = calledName(holder);

  const listed =
    node.type === 'scoped_call_expression' && receiverNode?.type === 'variable_name'
      ? ctx.loopClasses.get(receiverNode.text)
      : undefined;
  if (listed) {
    callOnEach(node, nameNode, listed, ctx);
    return;
  }

  // `Util\Text::trim()` starts at an import or this namespace: spelled out in full.
  const partial = receiverNode?.type === 'qualified_name' ? qualifiedClassName(ctx, receiverNode.text) : null;
  const writtenReceiver = partial ? `\\${partial}` : receiverText(receiverNode);
  const globalReceiver = globalReceiverOf(receiverNode, writtenReceiver, ctx);
  const genericReceiver = writtenReceiver ? elementKey(writtenReceiver) : null;
  const statedGeneric =
    genericReceiver !== writtenReceiver &&
    ctx.stack.some((scope) =>
      ctx.bindings.some((b) => b.scopeLocalId === scope && b.localName === genericReceiver),
    );
  ctx.addRef({
    scopeLocalId: ctx.scope,
    name: nameNode.text,
    receiver: statedGeneric ? genericReceiver : writtenReceiver,
    role: 'call',
    line: pos.lineStart,
    col: pos.colStart,
    off: pos.offStart,
    ...callMeta(node, ctx, {
      ...(inner ? { receiverRefOff: positionOf(inner).offStart } : {}),
      ...(holderCall ? { holderRefOff: positionOf(holderCall).offStart } : {}),
      // `static::m()` looks `m` up on the runtime class even where the class it
      // is written in declares a private `m`; `$this->m()` would not.
      ...(node.type === 'scoped_call_expression' && writtenReceiver === 'static' ? { lateBound: true } : {}),
      ...(globalReceiver
        ? { globalReceiver }
        : writtenReceiver?.includes('[') && !statedGeneric
          ? { containerReceiver: containerKey(writtenReceiver) }
          : {}),
    }),
  });
}

/** A string literal written as a class name: `'\\App\\Page'` or `'App\\Page'`. */
function classNameString(node: Node): string | null {
  const literal = stringLiteral(node);
  if (literal === null) return null;
  const name = literal.replace(/\\\\/g, '\\').replace(/^\\+/, '');
  return /^[A-Za-z_]\w*(?:\\[A-Za-z_]\w*)+$/.test(name) ? name : null;
}

function visitObjectCreation(node: Node, ctx: Context): void {
  const variable = node.namedChildren[0];
  const named = variable?.type === 'variable_name' ? ctx.stringClasses.get(variable.text) : undefined;
  if (variable && named) {
    // `new $class()` where `$class` holds one class name.
    const pos = positionOf(variable);
    ctx.addRef({
      scopeLocalId: ctx.scope,
      name: named.split('\\').pop()!,
      receiver: null,
      role: 'new',
      line: pos.lineStart,
      col: pos.colStart,
      off: pos.offStart,
      qualified: named,
      meta: { classString: true },
    });
    return;
  }
  const listed = variable?.type === 'variable_name' ? ctx.loopClasses.get(variable.text) : undefined;
  if (variable && listed) {
    // `new $class_name()` over a list of classes constructs each of them.
    const pos = positionOf(variable);
    for (const target of listed.classes) {
      const qualified = qualifiedClassName(ctx, target.text);
      ctx.addRef({
        scopeLocalId: ctx.scope,
        name: target.text.split('\\').pop()!,
        receiver: null,
        role: 'new',
        line: pos.lineStart,
        col: pos.colStart,
        off: pos.offStart,
        ...(qualified ? { qualified } : {}),
        meta: {
          classList: listed.source,
          ...(listed.lateBound
            ? { staticList: listed.lateBound.constant, listClass: listed.lateBound.owner }
            : {}),
        },
      });
    }
    return;
  }

  const target = node.namedChildren.find((c) => c.type === 'name' || c.type === 'qualified_name');
  if (!target) return;

  const pos = positionOf(target);
  const raw = target.text;
  // `new Own()` in `App` means `App\Own`, exactly as `extends Own` does.
  const qualified = writtenClass(ctx, raw);
  ctx.addRef({
    scopeLocalId: ctx.scope,
    name: raw.split('\\').pop()!,
    receiver: null,
    role: 'new',
    line: pos.lineStart,
    col: pos.colStart,
    off: pos.offStart,
    ...(qualified ? { qualified } : {}),
  });
}

/**
 * `const MODULES = [ Foo::class, Bar::class ]` in a class body, by name.
 *
 * Collected before the body is visited, because the constant is as often
 * declared below the method that loops over it as above. Entries that are not
 * `X::class` -- a string, `self::class`, an expression -- are skipped: only a
 * written class name says which class it is.
 */
function classListConstants(classNode: Node): Map<string, Node[]> {
  const lists = new Map<string, Node[]>();
  const body = classNode.namedChildren.find(
    (c) => c.type === 'declaration_list' || c.type === 'enum_declaration_list',
  );
  for (const declaration of body?.namedChildren ?? []) {
    if (declaration.type !== 'const_declaration') continue;
    for (const element of declaration.namedChildren) {
      if (element.type !== 'const_element') continue;
      const name = element.namedChildren.find((c) => c.type === 'name');
      const value = element.namedChildren.find((c) => c.type === 'array_creation_expression');
      if (!name || !value) continue;
      const classes = classNames(value);
      if (classes.length > 0) lists.set(name.text, classes);
    }
  }
  return lists;
}

/** The `X` of every `X::class` entry in an array literal. */
function classNames(array: Node): Node[] {
  const names: Node[] = [];
  for (const entry of array.namedChildren) {
    if (entry.type !== 'array_element_initializer') continue;
    // `Foo::class` or `'foo' => Foo::class`: the class is the value either way.
    const access = entry.namedChildren.length <= 2 ? entry.namedChildren.at(-1) : null;
    if (access?.type !== 'class_constant_access_expression') continue;
    const [scope, member] = access.namedChildren;
    if (member?.text !== 'class') continue;
    if (scope?.type === 'name' || scope?.type === 'qualified_name') names.push(scope);
  }
  return names;
}

/**
 * The keys of an array literal a method returns, as literals a pass can fold
 * (`self::PREFIX . 'text' => [...]`). A loop over the method's result binds
 * these keys, which is how a settings field or option is often named.
 */
function recordReturnedKeys(array: Node, ctx: Context): void {
  if (!ctx.callable) return;
  const keys = array.namedChildren
    .filter((element) => element.type === 'array_element_initializer' && element.namedChildren.length === 2)
    .map((element) => {
      const key = element.namedChildren[0]!;
      const literal = stringLiteral(key);
      if (literal !== null) return { kind: 'string', value: literal };
      const constant = constantReference(key, ctx);
      if (constant) return constant;
      const parts = concatParts(key, ctx);
      return parts ? { kind: 'expr', value: key.text.slice(0, 120), concat: parts } : null;
    })
    .filter((key): key is NonNullable<typeof key> => key !== null)
    .slice(0, 50);
  if (!keys.length) return;
  const meta = ctx.callable.meta ?? (ctx.callable.meta = {});
  meta.returnsKeys = [...((meta.returnsKeys as unknown[]) ?? []), ...keys].slice(0, 50);
}

/**
 * The rows of a returned list of registrations
 * (`array( array( 'route' => '/x', 'args' => array( 'callback' => ... ) ), ... )`),
 * for a pass that follows a loop over the method's result. Other lists are not
 * kept, so a method returning plain data does not grow the graph.
 */
function recordReturnedRows(array: Node, ctx: Context): void {
  if (!ctx.callable) return;
  const rows = array.namedChildren
    .map((element) => element.namedChildren[0])
    .filter((row) => row?.type === 'array_creation_expression' && /callback['"]\s*=>/.test(row.text))
    .map((row) => argumentLiteral(row!, ctx));
  if (rows.length) (ctx.callable.meta ??= {}).returnsRows = rows;
}

/** Whether a node sits in a call's argument list, stopping at the enclosing statement. */
function insideArguments(node: Node): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'arguments') return true;
    if (
      current.type.endsWith('_statement') ||
      current.type === 'compound_statement' ||
      current.type === 'method_declaration' ||
      current.type === 'function_definition' ||
      current.type === 'program'
    )
      return false;
  }
  return false;
}

/**
 * `array( $this, 'method' )`, `[ self::class, 'method' ]` or `[ Other::class, 'method' ]`
 * written as a value: a callable the enclosing code calls later, recorded as a
 * call of that method so the method that holds it reaches it.
 */
function callableArrayRef(node: Node, ctx: Context, role: 'call' | 'read'): void {
  if (ctx.scope === null) return;
  const elements = node.namedChildren.filter((child) => child.type === 'array_element_initializer');
  if (elements.length !== 2 || elements.some((element) => element.namedChildren.length !== 1)) return;
  const [first, second] = elements.map((element) => element.namedChildren[0]!) as [Node, Node];
  const method = stringLiteral(second);
  if (method === null || !/^[A-Za-z_]\w*$/.test(method)) return;
  const written = first.text.replace(/^&\s*/, '');
  let receiver: string | null = null;
  if (written === '$this' || written.toUpperCase() === '__CLASS__') receiver = '$this';
  else if (/^(?:self|static)::class$/i.test(written)) receiver = written.split('::')[0]!.toLowerCase();
  else if (first.type === 'class_constant_access_expression' && /::class$/i.test(written))
    receiver = written.slice(0, -7);
  if (!receiver) return;
  const pos = positionOf(second);
  ctx.addRef({
    scopeLocalId: ctx.scope,
    name: method,
    receiver,
    role,
    line: pos.lineStart,
    col: pos.colStart,
    off: pos.offStart,
    meta: { callable: true },
  });
}

/** Every entry an `X::class`; `[ Foo::class, 'method' ]` is a callback, not a list. */
function onlyClassNames(array: Node): Node[] {
  const entries = array.namedChildren.filter((entry) => entry.type === 'array_element_initializer');
  const classes = classNames(array);
  return classes.length > 0 && classes.length === entries.length ? classes : [];
}

/**
 * Classes handed over as a list: `$this->load( self::CLASSES )`,
 * `boot( [ A::class, B::class ] )`, or `return [ A::class ]` from the method a
 * loader asks for its classes.
 *
 * The loader that receives the list constructs each entry through a variable
 * (`new $class_name()`), which names no class; the list is the only place the
 * classes are written. Each entry is recorded as a construction by the method
 * that hands the list over, so a trace from the bootstrap reaches the modules
 * it boots and "what loads this class" has an answer.
 */
function classListRefs(classes: Node[], ctx: Context, source: string, via?: number): void {
  if (ctx.scope === null) return;
  for (const target of classes) {
    const pos = positionOf(target);
    const qualified = writtenClass(ctx, target.text);
    ctx.addRef({
      scopeLocalId: ctx.scope,
      name: target.text.split('\\').pop()!,
      receiver: null,
      role: 'new',
      line: pos.lineStart,
      col: pos.colStart,
      off: pos.offStart,
      ...(qualified ? { qualified } : {}),
      meta: { classList: source, ...(via !== undefined ? { via } : {}) },
    });
  }
}

function passedClassLists(node: Node, ctx: Context): void {
  const args = node.namedChildren.find((c) => c.type === 'arguments');
  // The call that receives the list, by the offset its own reference records.
  const callee = field(node, 'name') ?? field(node, 'function');
  const via = callee ? positionOf(callee).offStart : undefined;
  for (const argument of args?.namedChildren ?? []) {
    if (argument.type !== 'argument') continue;
    const inner = argument.namedChildren[0];
    if (inner?.type === 'class_constant_access_expression') {
      const [scope, member] = inner.namedChildren;
      const own = scope?.type === 'relative_scope' && (scope.text === 'self' || scope.text === 'static');
      const classes = own && member ? ctx.classLists.get(member.text) : undefined;
      if (classes) classListRefs(classes, ctx, inner.text, via);
    } else if (inner?.type === 'array_creation_expression') {
      const classes = onlyClassNames(inner);
      if (classes.length > 0) classListRefs(classes, ctx, 'array', via);
    }
  }
}

/**
 * A subclass's own class lists, for a parent that iterates them through
 * `static::`.
 *
 * `foreach ( static::MODULES as $c ) { new $c(); }` in a base class constructs
 * whatever list the runtime class declares, and a subclass redeclaring MODULES
 * -- the reason to write `static::` -- is usually in another file. Each entry is
 * recorded as a reference in the class's own scope, marked `listedIn`, for the
 * resolver to name; it is not a construction by the class, and makes no edge of
 * its own. Only a class that extends another can be overriding one.
 */
function listingRefs(node: Node, ctx: Context): void {
  if (!node.namedChildren.some((c) => c.type === 'base_clause')) return;
  for (const [constant, classes] of ctx.classLists) {
    for (const target of classes) {
      const pos = positionOf(target);
      const qualified = writtenClass(ctx, target.text);
      ctx.addRef({
        scopeLocalId: ctx.scope,
        name: target.text.split('\\').pop()!,
        receiver: null,
        role: 'new',
        line: pos.lineStart,
        col: pos.colStart,
        off: pos.offStart,
        ...(qualified ? { qualified } : {}),
        meta: { listedIn: constant },
      });
    }
  }
}

/**
 * `foreach ( self::MODULES as $class_name ) { new $class_name(); }`.
 *
 * The loader idiom: a class lists the classes it boots in a constant and
 * constructs each in a loop. The `new` names no class, so without this the
 * trace from the bootstrap stops at the loop and every module looks
 * unreachable. Only a list this class declares (`self::`, `static::`) or an
 * inline literal counts, and only while the loop variable is not reassigned in
 * the body.
 */
function visitForeach(node: Node, ctx: Context, input: ExtractInput): void {
  const [iterable, binding] = node.namedChildren;
  const variable = binding?.type === 'pair' ? binding.namedChildren.at(-1) : binding;
  const body = field(node, 'body');
  let listed: LoopClasses | null = null;

  if (iterable && variable?.type === 'variable_name' && body) {
    if (iterable.type === 'class_constant_access_expression') {
      const [scope, member] = iterable.namedChildren;
      const own = scope?.type === 'relative_scope' && (scope.text === 'self' || scope.text === 'static');
      const classes = own && member ? ctx.classLists.get(member.text) : undefined;
      if (classes) {
        listed = { classes, source: iterable.text };
        if (scope!.text === 'static' && ctx.container) {
          listed.lateBound = { constant: member!.text, owner: ctx.container };
        }
      }
    } else if (iterable.type === 'array_creation_expression') {
      const classes = classNames(iterable);
      if (classes.length > 0) listed = { classes, source: 'array' };
    }
    if (listed && reassigns(body, variable.text)) listed = null;
  }

  // Every variable this loop binds now holds what it iterates, not a class an
  // outer loop listed: `foreach ( $unknown as $c )` inside one over MODULES.
  const bound = (binding?.type === 'pair' ? binding.namedChildren : [binding])
    .filter((n): n is Node => n?.type === 'variable_name')
    .map((n) => n.text);
  const loops = ctx.loopClasses;
  ctx.loopClasses = new Map([...loops].filter(([name]) => !bound.includes(name)));
  if (listed && variable) ctx.loopClasses.set(variable.text, listed);
  visitChildren(node, ctx, input);
  // Once this loop has run, its variables hold what it iterated last, for the
  // rest of any enclosing loop too.
  for (const name of bound) loops.delete(name);
  ctx.loopClasses = loops;
}

/** An assignment to the variable in this function's own body -- not in a
 *  closure or nested declaration, whose variables are its own. */
function reassigns(node: Node, variable: string): boolean {
  if (
    (node.type === 'assignment_expression' || node.type === 'reference_assignment_expression') &&
    field(node, 'left')?.text === variable
  )
    return true;
  return node.namedChildren.some(
    (child) => !OWN_VARIABLES.includes(child.type) && reassigns(child, variable),
  );
}

const OWN_VARIABLES = [
  ...ANONYMOUS_CALLABLE,
  'function_definition',
  'method_declaration',
  'class_declaration',
];

/** The body of `new class(...) { ... }`, or null for `new Foo(...)`. */
function anonymousClassBody(node: Node): Node | null {
  const children = node.namedChildren;
  return (
    children.find((c) => c.type === 'declaration_list') ??
    children.find((c) => c.type === 'anonymous_class')?.childForFieldName('body') ??
    null
  );
}

/**
 * `new class extends WP_HTML_Processor { ... }` -- a class with no name.
 *
 * Without a scope of its own, its body is visited in the *enclosing* class's
 * scope: its methods take that class's qname, and `$this` inside them binds to
 * the enclosing class. `$this->get_tag()` inside the anonymous processor in
 * `class-wp-block.php` was looked up on `WP_Block`, which does not have it --
 * and once the receiver-typing rule stopped guessing past a known type, ten
 * references in WordPress core abstained on a binding that was simply wrong.
 * Seven files in `wp-includes` use `new class`.
 *
 * The name is an ordinal within the file, like a closure's: stable under edits
 * to the rest of the file, which is what the symbol id contract requires.
 */
function visitAnonymousClass(node: Node, ctx: Context, input: ExtractInput): void {
  const body = anonymousClassBody(node);
  if (!body) return;

  // Constructor arguments are evaluated where the expression is written, not
  // inside the new class -- so they are visited before the scope opens.
  const args = node.namedChildren.find((c) => c.type === 'arguments');
  if (args) visitChildren(args, ctx, input);

  const ordinal = ctx.anonymousClassCount++;
  const base = ctx.container ?? qualify(ctx.namespace, '');
  const qname = `${input.path}:${base}{class#${ordinal}}`;
  const pos = positionOf(node);

  const outer = ctx.scope;
  const previousContainer = ctx.container;
  const previousContainerScope = ctx.containerScope;
  const previousContainerKind = ctx.containerKind;
  ctx.container = qname;
  ctx.containerKind = 'class';
  const opened = ctx.openScope('class', null, node);
  ctx.containerScope = opened;
  ctx.addSymbol({
    scopeLocalId: outer,
    kind: 'class',
    name: 'class@anonymous',
    qname,
    discriminator: String(ordinal),
    opensScopeLocalId: opened,
    ...pos,
    ...signatureOf(node, input),
    meta: { anonymous: true },
  });

  pushBaseRefs(node.namedChildren.find((c) => c.type === 'anonymous_class') ?? node, ctx);
  bindSelf(ctx, qname, node.namedChildren.find((c) => c.type === 'anonymous_class') ?? node);
  visitChildren(body, ctx, input);
  ctx.closeScope();
  ctx.container = previousContainer;
  ctx.containerScope = previousContainerScope;
  ctx.containerKind = previousContainerKind;
}

function visitInclude(node: Node, ctx: Context): void {
  const argument = node.namedChildren[0];
  if (!argument) return;
  const literal = stringLiteral(argument);
  if (literal === null) {
    const pos = positionOf(node);
    ctx.addRef({
      scopeLocalId: ctx.scope,
      name: node.type.startsWith('require') ? 'require' : 'include',
      receiver: null,
      role: 'call',
      line: pos.lineStart,
      col: pos.colStart,
      off: pos.offStart,
      meta: {
        class_loading: {
          classification: 'partial_runtime',
          unresolved: true,
          expression: argument.text,
          candidates: [],
        },
      },
    });
  }
  ctx.imports.push({
    specifier: literal ?? argument.text,
    scopeLocalId: ctx.scope,
    line: positionOf(node).lineStart,
    kind: 'require',
  });
}

/**
 * Everything a call site records: its arguments, and the local its result flows
 * into.
 *
 * One `meta` object, built once. Spreading two of them into the same reference
 * silently keeps the last -- which cost three argument counts, and with them
 * three correct answers, before the labelled sample said so.
 */
function callMeta(
  node: Node,
  ctx: Context,
  extra: Record<string, unknown> = {},
): { meta: Record<string, unknown> } | Record<string, never> {
  const args = argumentMeta(node, ctx).meta ?? {};
  const pending = ctx.assignTo;
  const assigns = pending && pending.off === node.startIndex ? { assigns: pending.name } : {};
  if (pending && pending.off === node.startIndex) ctx.assignTo = null;

  const doc = docCommentAbove(node.parent?.type === 'expression_statement' ? node.parent : node, ctx.source, [
    'comment',
  ]);
  const meta = { ...args, ...assigns, ...extra, ...(doc ? { doc } : {}) };
  return Object.keys(meta).length > 0 ? { meta } : {};
}

/**
 * Literal call arguments, kept in ref meta.
 *
 * Framework packs need these -- `add_action('init', ...)` is only meaningful
 * with the literal `'init'` -- and a graph-to-graph pass cannot recover them
 * without re-parsing. Storing them here is what lets M3 run without touching
 * an AST.
 */
/** An array handed to a call: its values, and what each string key holds. */
function arrayArgument(inner: Node, ctx: Context) {
  // `[$this, 'method']` — the common WordPress callback shape.
  const parts = inner.namedChildren
    .map(
      (el) =>
        stringLiteral(el.namedChildren[0] ?? el) ??
        classReference(el.namedChildren[0] ?? el, ctx) ??
        (el.namedChildren[0] ?? el).text,
    )
    .filter((v): v is string => typeof v === 'string');
  const properties: Record<string, unknown> = {};
  for (const element of inner.namedChildren) {
    if (element.namedChildren.length < 2) continue;
    const key = stringLiteral(element.namedChildren[0]!);
    const value = element.namedChildren.at(-1)!;
    if (key !== null) properties[key] = argumentLiteral(value, ctx);
  }
  // A list of arrays (several option sets in one call) keeps each
  // element's structure; `value` alone flattens them to source text.
  const positional = inner.namedChildren
    .filter((el) => el.namedChildren.length === 1)
    .map((el) => el.namedChildren[0]!);
  const items = positional.some((el) => el.type === 'array_creation_expression')
    ? { items: positional.map((el) => argumentLiteral(el, ctx)) }
    : {};
  return {
    kind: 'array',
    value: parts,
    ...(Object.keys(properties).length ? { properties } : {}),
    ...items,
  };
}

/** One argument, as much of it as the source states. */
function argumentValue(inner: Node, ctx: Context) {
  const literal = stringLiteral(inner) ?? magicClass(inner, ctx);
  if (literal !== null) return { kind: 'string', value: literal };
  // `"save_post_{$type}"` is NOT the literal `save_post_`. Treating it as
  // one would invent a hook and attach handlers to it. Emit a pattern with
  // the static prefix instead, which is what M3 matches concrete fires on.
  const pattern = interpolatedPrefix(inner);
  if (pattern !== null)
    return {
      kind: 'pattern',
      prefix: pattern,
      segments: stringSegments(inner),
      raw: inner.text.slice(0, 512),
    };
  if (inner.type === 'integer') return { kind: 'int', value: Number(inner.text) };
  if (inner.type === 'array_creation_expression') return arrayArgument(inner, ctx);
  if (ANONYMOUS_CALLABLE.includes(inner.type as (typeof ANONYMOUS_CALLABLE)[number])) {
    return { kind: 'closure', line: inner.startPosition.row + 1 };
  }
  const constant = constantReference(inner, ctx);
  if (constant) return constant;
  const parts = concatParts(inner, ctx);
  return { kind: 'expr', value: inner.text.slice(0, 512), ...(parts ? { concat: parts } : {}) };
}

function argumentMeta(node: Node, ctx: Context): { meta: Record<string, unknown> } | Record<string, never> {
  const args = node.namedChildren.find((c) => c.type === 'arguments');
  if (!args) return {};

  const values = args.namedChildren
    .filter((a) => a.type === 'argument')
    .map((a) => argumentValue(a.namedChildren[0] ?? a, ctx));

  // The count matters even when no argument is a literal: it is what tells the
  // real `__( $text, $domain )` from the no-argument stub of the same name. A
  // spread makes the count unknown, and an unknown count must not filter
  // anything -- so it is simply not recorded.
  const spread = args.namedChildren.some(
    (a) => a.type === 'variadic_placeholder' || (a.type === 'argument' && a.text.startsWith('...')),
  );
  const argc = spread ? {} : { argc: args.namedChildren.filter((a) => a.type === 'argument').length };

  return values.length > 0 || !spread
    ? { meta: { ...argc, ...(values.length > 0 ? { args: values } : {}) } }
    : {};
}

/**
 * The pieces of a string concatenation, or of a lone `$this->name`, when at
 * least one piece is something a pass can look up: a string literal, a
 * constant, or a property of the enclosing class.
 *
 * Kept beside the written text (the argument stays an `expr`) so a consumer
 * that reads the text sees no change. A property is `late` because a subclass
 * may redeclare its default.
 */
/**
 * `__CLASS__` as the qualified name of the class it is written in. Not in a
 * trait, where it names whichever class uses the trait.
 */
function magicClass(node: Node, ctx: Context): string | null {
  const magic = node.text.toUpperCase();
  // `__NAMESPACE__ . '\\CLI'` names a class the same way a literal would.
  if (magic === '__NAMESPACE__') return ctx.namespace ?? '';
  if (magic !== '__CLASS__' || !ctx.container || ctx.containerKind === 'trait') return null;
  return ctx.container;
}

function concatParts(node: Node, ctx: Context): Record<string, unknown>[] | null {
  const pieces: Node[] = [];
  const flatten = (n: Node, depth: number): boolean => {
    while (n.type === 'parenthesized_expression' && n.namedChildren.length === 1) n = n.namedChildren[0]!;
    if (n.type === 'binary_expression' && field(n, 'operator')?.text === '.') {
      const left = field(n, 'left'),
        right = field(n, 'right');
      return !!left && !!right && depth < 32 && flatten(left, depth + 1) && flatten(right, depth + 1);
    }
    pieces.push(n);
    return true;
  };
  if (!flatten(node, 0)) return null;
  if (pieces.length === 1 && !thisProperty(pieces[0]!)) return null;
  const parts = pieces.map((piece): Record<string, unknown> => {
    const literal = stringLiteral(piece);
    if (literal !== null) return { kind: 'string', value: literal };
    const magic = magicClass(piece, ctx);
    if (magic !== null) return { kind: 'string', value: magic };
    const property = thisProperty(piece);
    if (property && ctx.container) {
      return {
        kind: 'property',
        target: `${ctx.container}::$${property}`,
        raw: piece.text.slice(0, 120),
        late: true,
        ...(ctx.containerKind === 'trait' ? { trait: true } : {}),
      };
    }
    return constantReference(piece, ctx) ?? { kind: 'expr', value: piece.text.slice(0, 120) };
  });
  return parts.some((part) => part.kind !== 'expr') ? parts : null;
}

/**
 * `self::HOOK`, `Foo::HOOK` or `MY_HOOK` as a call argument: a name for a value
 * declared elsewhere, often in another file or later in this one.
 *
 * Extraction sees one file, so it records which constant is meant and the
 * passes look its value up in the graph. `target` is fully qualified the way
 * PHP resolves it here; `static::` is marked `late` because a subclass may
 * redeclare it, and `parent::` starts the lookup above the enclosing class.
 * An unqualified constant in a namespace falls back to the global one, so it
 * carries that `fallback` too.
 */
const RELATIVE_SCOPES = ['self', 'static', 'parent'];

function constantReference(node: Node, ctx: Context): Record<string, unknown> | null {
  const raw = node.text.slice(0, 120);
  if (node.type === 'class_constant_access_expression') {
    const [scope, name] = node.namedChildren;
    if (!scope || !name || name.type !== 'name' || name.text === 'class') return null;
    // The keywords are case-insensitive, and the grammar parses `Self` or
    // `PARENT` as a plain name rather than a relative scope.
    const relative = scope.text.toLowerCase();
    if (scope.type === 'relative_scope' || (scope.type === 'name' && RELATIVE_SCOPES.includes(relative))) {
      if (!ctx.container) return null;
      const target = `${ctx.container}::${name.text}`;
      // In a trait, self/static/parent mean the class that uses it: the folder
      // resolves them there.
      const trait = ctx.containerKind === 'trait' ? { trait: true } : {};
      if (relative === 'static') return { kind: 'const', target, raw, late: true, ...trait };
      if (relative === 'parent') return { kind: 'const', target, raw, parent: true, ...trait };
      return { kind: 'const', target, raw, ...trait };
    }
    if (scope.type !== 'name' && scope.type !== 'qualified_name') return null;
    return { kind: 'const', target: `${className(scope.text, ctx)}::${name.text}`, raw };
  }
  if (node.type === 'name') {
    // `use const Lib\HOOK as H` names exactly one constant; PHP neither
    // prefixes it nor falls back to a global one.
    const imported = importedName(
      ctx,
      (b) => ctx.memberImports.get(b) === 'const' && b.localName === node.text,
    );
    if (imported) return { kind: 'const', target: imported, raw };
    const target = qualify(ctx.namespace, node.text);
    return { kind: 'const', target, ...(target !== node.text ? { fallback: node.text } : {}), raw };
  }
  if (node.type === 'qualified_name') return { kind: 'const', target: className(node.text, ctx), raw };
  return null;
}

/**
 * A qualified class or constant name as written, resolved the way PHP does:
 * `\A\B` as is, `namespace\B` in the current namespace, otherwise the first
 * segment through the class and namespace `use` aliases in scope (matched
 * case-insensitively, as PHP matches them), else the current namespace.
 */
function className(written: string, ctx: Context): string {
  if (written.startsWith('\\')) return normaliseQualified(written);
  const [head, ...rest] = written.split('\\');
  if (rest.length && head!.toLowerCase() === 'namespace') return qualify(ctx.namespace, rest.join('\\'));
  const lower = head!.toLowerCase();
  const imported = importedName(ctx, (b) => !ctx.memberImports.has(b) && b.localName.toLowerCase() === lower);
  if (imported) return [imported, ...rest].join('\\');
  return qualify(ctx.namespace, written);
}

/** The target of the innermost `use` binding in scope that `match` accepts. */
function importedName(ctx: Context, match: (binding: ExtractedBinding) => boolean): string | null {
  for (let i = ctx.stack.length - 1; i >= 0; i--) {
    const scope = ctx.stack[i]!;
    const alias = ctx.bindings.find((b) => b.scopeLocalId === scope && b.kind === 'use' && match(b));
    if (alias?.targetQname) return alias.targetQname;
  }
  return null;
}

const LITERAL_PARTS = ['string_content', 'escape_sequence'];

/** PHP's double-quoted escapes, as one alternation so each match is one escape. */
const DOUBLE_QUOTED_ESCAPE = /\\(?:u\{([0-9A-Fa-f]+)\}|x([0-9A-Fa-f]{1,2})|([0-7]{1,3})|([nrtvef\\$"]))/g;
const SIMPLE_ESCAPES: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  e: '\x1b',
  f: '\f',
  '\\': '\\',
  $: '$',
  '"': '"',
};

/**
 * The value of one literal part of a string, decoded the way PHP decodes it,
 * or null when it cannot be stated as text.
 *
 * Single quotes unescape only `\\` and `\'`; double quotes have the usual set,
 * and anything unrecognised (`\q`, `\'`) stays as written. An octal or hex
 * escape above 0x7F is a raw byte, not a character, so it declines rather than
 * invent one.
 */
function literalPart(part: Node, single: boolean): string | null {
  if (part.type !== 'escape_sequence') return part.text;
  if (single) return part.text.replace(/\\([\\'])/g, '$1');
  let ok = true;
  const value = part.text.replace(
    DOUBLE_QUOTED_ESCAPE,
    (whole, unicode?: string, hex?: string, octal?: string, simple?: string) => {
      if (simple !== undefined) return SIMPLE_ESCAPES[simple]!;
      if (unicode !== undefined) {
        const code = parseInt(unicode, 16);
        if (code > 0x10ffff) {
          ok = false;
          return whole;
        }
        return String.fromCodePoint(code);
      }
      const byte = hex !== undefined ? parseInt(hex, 16) : parseInt(octal!, 8) & 0xff;
      if (byte > 0x7f) {
        ok = false;
        return whole;
      }
      return String.fromCharCode(byte);
    },
  );
  return ok ? value : null;
}

/** Whether a string node is single-quoted (`'a'`, `b'a'`): only `\\` and `\'` escape. */
const singleQuoted = (node: Node) => /^[bB]?'/.test(node.text);

/** The full value of a string, or null if any part of it is interpolated. */
function stringLiteral(node: Node): string | null {
  if (node.type !== 'string' && node.type !== 'encapsed_string') return null;

  // Any child that is not literal text means the value is not known statically.
  if (node.namedChildren.some((c) => !LITERAL_PARTS.includes(c.type))) return null;

  // An escape (`\x5f`, `\'`) is not its source text: decode it, since joining
  // only the plain text would invent a different name.
  if (node.namedChildren.length > 0) {
    const single = singleQuoted(node);
    let value = '';
    for (const part of node.namedChildren) {
      const decoded = literalPart(part, single);
      if (decoded === null) return null;
      value += decoded;
    }
    return value;
  }

  // No content node: either an empty string, or something unrecognised.
  return /^(''|"")$/.test(node.text) ? '' : null;
}

/** Each part of a string that is not a literal: its decoded text, or `*` for
 *  an interpolation or an escape that has no textual value. */
function stringSegments(node: Node): string[] {
  const single = singleQuoted(node);
  return node.namedChildren.map(
    (part) => (LITERAL_PARTS.includes(part.type) ? literalPart(part, single) : null) ?? '*',
  );
}

/** The static prefix of an interpolated string, e.g. `save_post_` from
 *  `"save_post_{$type}"`. Null when the node is not an interpolated string. */
function interpolatedPrefix(node: Node): string | null {
  if (node.type !== 'string' && node.type !== 'encapsed_string') return null;
  if (node.namedChildren.length === 0) return null;
  const single = singleQuoted(node);
  let prefix = '';
  for (const part of node.namedChildren) {
    const decoded = LITERAL_PARTS.includes(part.type) ? literalPart(part, single) : null;
    if (decoded === null) break;
    prefix += decoded;
  }
  return prefix;
}

function docOf(node: Node, input: ExtractInput): { doc: string } | Record<string, never> {
  const doc = docCommentAbove(node, input.source, COMMENT_TYPES);
  return doc ? { doc } : {};
}

function inlineOf(node: Node, input: ExtractInput): { inlineSource: string } | Record<string, never> {
  const inline = inlineSourceOf(node, input.source);
  return inline ? { inlineSource: inline } : {};
}

/** The declaration line up to the body -- enough for an agent to see a call
 *  signature without fetching source. */
function signatureOf(node: Node, input: ExtractInput): { signature: string } | Record<string, never> {
  const body =
    node.namedChildren.find((c) => c.type === 'compound_statement' || c.type === 'declaration_list') ??
    anonymousClassBody(node);
  const end = body ? body.startIndex : node.endIndex;
  const text = input.source.slice(node.startIndex, end).trim().replace(/\s+/g, ' ');
  if (text.length === 0 || text.length > 400) return {};
  return { signature: text };
}

/**
 * `Foo::class` as the class it names, resolved through the namespace and
 * imports, so a `[ Foo::class, 'method' ]` callback names its class in full.
 * `self::class` and `static::class` stay relative for the resolver.
 */
function classReference(node: Node, ctx: Context): string | null {
  if (node.type !== 'class_constant_access_expression') return null;
  const [scope, name] = node.namedChildren;
  if (!scope || name?.text.toLowerCase() !== 'class') return null;
  if (scope.type === 'relative_scope' || RELATIVE_SCOPES.includes(scope.text.toLowerCase())) return null;
  return scope.type === 'name' || scope.type === 'qualified_name' ? className(scope.text, ctx) : null;
}

function argumentLiteral(node: Node, ctx: Context, depth = 0): Record<string, unknown> {
  const value = stringLiteral(node);
  if (value !== null) return { kind: 'string', value };
  if (node.type === 'integer') return { kind: 'int', value: Number(node.text) };
  if (ANONYMOUS_CALLABLE.includes(node.type as (typeof ANONYMOUS_CALLABLE)[number]))
    return { kind: 'closure', line: node.startPosition.row + 1 };
  if (node.type === 'array_creation_expression' && depth < 8) {
    const properties: Record<string, unknown> = {};
    const values: unknown[] = [];
    for (const item of node.namedChildren) {
      const last = item.namedChildren.at(-1) ?? item;
      if (item.namedChildren.length > 1) {
        const key = stringLiteral(item.namedChildren[0]!);
        if (key !== null) properties[key] = argumentLiteral(last, ctx, depth + 1);
      } else values.push(argumentLiteral(last, ctx, depth + 1));
    }
    return { kind: 'array', value: values, properties };
  }
  const cls = classReference(node, ctx);
  return { kind: 'expr', value: node.text.slice(0, 512), ...(cls ? { class: cls } : {}) };
}
