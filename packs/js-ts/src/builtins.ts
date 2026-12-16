/**
 * JavaScript and TypeScript builtins and ubiquitous globals.
 *
 * The global-object list matters more here than the function list: most
 * unresolved JavaScript calls in a real repository are `_.each`, `$.extend`,
 * `Math.round` or `document.createElement` -- external by nature, not gaps in
 * the index.
 */
export const JS_BUILTINS: readonly string[] = [
  'require', 'import', 'eval', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
  'encodeURI', 'encodeURIComponent', 'decodeURI', 'decodeURIComponent',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask',
  'structuredClone', 'fetch', 'alert', 'confirm', 'prompt', 'btoa', 'atob',
  'Symbol', 'BigInt', 'Boolean', 'Number', 'String', 'Object', 'Array', 'Function',
  'Date', 'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'Map', 'Set',
  'WeakMap', 'WeakSet', 'Promise', 'Proxy', 'Reflect', 'ArrayBuffer', 'DataView',
  'Uint8Array', 'Int32Array', 'Float64Array', 'URL', 'URLSearchParams', 'Intl',
  'AbortController', 'Event', 'CustomEvent', 'FormData', 'Headers', 'Request', 'Response',
];

export const JS_GLOBALS: readonly string[] = [
  // runtime and DOM
  'Math', 'JSON', 'console', 'document', 'window', 'globalThis', 'navigator',
  'location', 'history', 'localStorage', 'sessionStorage', 'process', 'performance',
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Date', 'Promise', 'Symbol',
  'Reflect', 'Intl', 'RegExp', 'Error', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'ArrayBuffer', 'URL', 'URLSearchParams', 'crypto', 'CSS', 'Node', 'Element',
  // ubiquitous external libraries; a call on these is external, not missing
  '$', 'jQuery', '_', 'lodash', 'moment', 'dayjs', 'axios', 'React', 'ReactDOM',
  'Backbone', 'Handlebars', 'wp', 'jest', 'expect', 'describe', 'chai',
  // conventional local names for runtime-provided objects
  'event', 'e', 'ev', 'err', 'error', 'res', 'req', 'ctx',
];
