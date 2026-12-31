/**
 * Node and edge vocabulary.
 *
 * Hardcoding edge kinds such as `fires_hook` / `listens_hook` in the indexer,
 * the call graph, the analysis weights, and the visualizer's colour table means
 * an edge type introduced anywhere else gets no colour, no traversal weight,
 * and no traversal. Here the registry is the only source of truth, and the
 * resolver, the traversal code, and the visualizer all read from it.
 */

export interface EdgeKind {
  /** Stable wire name, e.g. `calls`. Pack-contributed kinds should be prefixed
   *  with the pack id, e.g. `wp:fires`. */
  readonly id: string;
  readonly label: string;
  /** Traversal weight for community detection and ranking. Higher binds tighter. */
  readonly weight: number;
  /** Whether this edge represents control flow, and so belongs in execution
   *  traces and impact analysis. */
  readonly control: boolean;
  /** Colour for the visualizer. Pack-contributed kinds render automatically. */
  readonly color: string;
  /**
   * What the edge means to queries that do not know the pack, recorded in
   * `edge_roles`: `calls` for an edge that hands control to its target the way
   * a call does (a callback passed on, a closure, a virtual dispatch, a client
   * request to a server handler), so callers and callees include it; `fires`
   * for an edge that makes a hook or event run (scheduling it counts), so a
   * hook's "fired by" lists it.
   */
  readonly role?: 'calls' | 'fires';
  readonly description: string;
}

export interface SymbolKind {
  readonly id: string;
  readonly label: string;
  /** Visualizer glyph. */
  readonly shape: 'circle' | 'square' | 'diamond' | 'triangle' | 'hexagon';
  readonly description: string;
}

/** Structural kinds owned by core. Everything else comes from a pack. */
export const CORE_EDGE_KINDS: readonly EdgeKind[] = [
  {
    id: 'contains',
    label: 'contains',
    weight: 10,
    control: false,
    color: '#64748b',
    description: 'Lexical containment, derived from the scope tree.',
  },
  {
    id: 'calls',
    label: 'calls',
    weight: 3,
    control: true,
    color: '#3b82f6',
    description: 'A resolved call.',
  },
  {
    id: 'constructs',
    label: 'constructs',
    weight: 4,
    control: true,
    color: '#8b5cf6',
    description: 'Instantiation.',
  },
  {
    id: 'extends',
    label: 'extends',
    weight: 9,
    control: false,
    color: '#ef4444',
    description: 'Class inheritance.',
  },
  {
    id: 'implements',
    label: 'implements',
    weight: 8,
    control: false,
    color: '#f97316',
    description: 'Interface implementation.',
  },
  {
    id: 'imports',
    label: 'imports',
    weight: 6,
    control: false,
    color: '#14b8a6',
    description: 'Module import, resolved to a file.',
  },
  {
    id: 'returns',
    label: 'returns',
    weight: 5,
    control: false,
    color: '#a3a3a3',
    description: 'Declared return type.',
  },
  {
    id: 'reads',
    label: 'reads',
    weight: 2,
    control: false,
    color: '#84cc16',
    description: 'Reads a symbol.',
  },
  {
    id: 'writes',
    label: 'writes',
    weight: 2,
    control: false,
    color: '#eab308',
    description: 'Writes a symbol.',
  },
  {
    id: 'platform',
    label: 'platform',
    weight: 1,
    control: false,
    color: '#94a3b8',
    description:
      'A call into the platform the repository runs on, which is not in the tree. The target is a leaf: `platform:<id>:<qname>`.',
  },
];

export const CORE_SYMBOL_KINDS: readonly SymbolKind[] = [
  { id: 'file', label: 'file', shape: 'square', description: 'A source file.' },
  { id: 'namespace', label: 'namespace', shape: 'hexagon', description: 'A namespace or module.' },
  { id: 'class', label: 'class', shape: 'square', description: 'A class.' },
  { id: 'interface', label: 'interface', shape: 'diamond', description: 'An interface or protocol.' },
  { id: 'trait', label: 'trait', shape: 'diamond', description: 'A trait or mixin.' },
  { id: 'function', label: 'function', shape: 'circle', description: 'A free function.' },
  { id: 'method', label: 'method', shape: 'circle', description: 'A method.' },
  { id: 'property', label: 'property', shape: 'triangle', description: 'A field or property.' },
  { id: 'constant', label: 'constant', shape: 'triangle', description: 'A constant.' },
  { id: 'variable', label: 'variable', shape: 'triangle', description: 'A variable.' },
];
