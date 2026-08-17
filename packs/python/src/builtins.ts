/**
 * Python builtins.
 *
 * Unlike PHP's, this list is effectively complete: `builtins` is a small closed
 * set, so an unresolved bare call in Python that is not here is genuinely a gap.
 */
export const PY_BUILTINS: readonly string[] = [
  'abs', 'aiter', 'all', 'anext', 'any', 'ascii', 'bin', 'bool', 'breakpoint',
  'bytearray', 'bytes', 'callable', 'chr', 'classmethod', 'compile', 'complex',
  'delattr', 'dict', 'dir', 'divmod', 'enumerate', 'eval', 'exec', 'filter',
  'float', 'format', 'frozenset', 'getattr', 'globals', 'hasattr', 'hash', 'help',
  'hex', 'id', 'input', 'int', 'isinstance', 'issubclass', 'iter', 'len', 'list',
  'locals', 'map', 'max', 'memoryview', 'min', 'next', 'object', 'oct', 'open',
  'ord', 'pow', 'print', 'property', 'range', 'repr', 'reversed', 'round', 'set',
  'setattr', 'slice', 'sorted', 'staticmethod', 'str', 'sum', 'super', 'tuple',
  'type', 'vars', 'zip', '__import__',
  // exceptions raised and caught everywhere
  'Exception', 'BaseException', 'ValueError', 'TypeError', 'KeyError', 'IndexError',
  'AttributeError', 'RuntimeError', 'StopIteration', 'NotImplementedError',
  'FileNotFoundError', 'OSError', 'ImportError', 'ZeroDivisionError', 'AssertionError',
];

/** Receivers provided by the standard library or the runtime. */
export const PY_GLOBALS: readonly string[] = [
  'os', 'sys', 're', 'json', 'math', 'time', 'datetime', 'random', 'itertools',
  'functools', 'collections', 'typing', 'logging', 'pathlib', 'subprocess',
  'threading', 'asyncio', 'io', 'csv', 'copy', 'uuid', 'hashlib', 'base64',
  'traceback', 'inspect', 'warnings', 'unittest', 'pytest', 'shutil', 'glob',
  'string', 'textwrap', 'operator', 'pickle', 'socket', 'struct', 'tempfile',
  'self', 'cls', 'super',
];
