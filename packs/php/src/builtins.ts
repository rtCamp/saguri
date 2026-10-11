/**
 * PHP language builtins.
 *
 * Not exhaustive -- PHP ships well over a thousand functions. The list covers
 * what actually appears in real code, and anything missing is reported as
 * "unknown" rather than quietly excused, which is the safe direction to be
 * wrong in.
 */
export const PHP_BUILTINS: readonly string[] = [
  // language constructs that parse as calls
  'isset', 'unset', 'empty', 'die', 'exit', 'eval', 'list', 'array', 'print', 'echo',
  'compact', 'extract', 'define', 'defined', 'constant',

  // output and formatting
  'sprintf', 'printf', 'vsprintf', 'vprintf', 'number_format', 'var_dump', 'var_export',
  'print_r', 'json_encode', 'json_decode', 'serialize', 'unserialize', 'nl2br',

  // strings
  'strlen', 'strpos', 'stripos', 'strrpos', 'substr', 'substr_count', 'substr_replace',
  'str_replace', 'str_ireplace', 'str_repeat', 'str_pad', 'str_split', 'str_contains',
  'str_starts_with', 'str_ends_with', 'strtolower', 'strtoupper', 'ucfirst', 'ucwords',
  'lcfirst', 'trim', 'ltrim', 'rtrim', 'explode', 'implode', 'join', 'strrev', 'strcmp',
  'strcasecmp', 'strncmp', 'strncasecmp', 'strstr', 'stristr', 'strrchr', 'wordwrap',
  'htmlspecialchars', 'htmlspecialchars_decode', 'htmlentities', 'html_entity_decode',
  'strip_tags', 'addslashes', 'stripslashes', 'nl2br', 'sprintf', 'levenshtein',
  'similar_text', 'soundex', 'metaphone', 'str_word_count', 'chunk_split', 'strtr',
  'mb_strlen', 'mb_substr', 'mb_strtolower', 'mb_strtoupper', 'mb_strpos', 'mb_convert_encoding',
  'iconv', 'urlencode', 'urldecode', 'rawurlencode', 'rawurldecode', 'base64_encode',
  'base64_decode', 'md5', 'sha1', 'hash', 'crc32', 'uniqid', 'nl2br', 'quotemeta',

  // arrays
  'count', 'sizeof', 'in_array', 'array_search', 'array_keys', 'array_values',
  'array_merge', 'array_merge_recursive', 'array_combine', 'array_slice', 'array_splice',
  'array_map', 'array_filter', 'array_reduce', 'array_walk', 'array_key_exists',
  'array_flip', 'array_reverse', 'array_unique', 'array_diff', 'array_diff_key',
  'array_diff_assoc', 'array_intersect', 'array_intersect_key', 'array_fill',
  'array_fill_keys', 'array_pad', 'array_push', 'array_pop', 'array_shift',
  'array_unshift', 'array_sum', 'array_product', 'array_column', 'array_chunk',
  'array_rand', 'array_key_first', 'array_key_last', 'range', 'shuffle', 'sort', 'rsort',
  'usort', 'uasort', 'uksort', 'asort', 'arsort', 'ksort', 'krsort', 'natsort',
  'natcasesort', 'array_multisort', 'current', 'key', 'next', 'prev', 'reset', 'end',
  'each', 'iterator_to_array',

  // types
  'is_array', 'is_string', 'is_int', 'is_integer', 'is_long', 'is_float', 'is_double',
  'is_bool', 'is_null', 'is_numeric', 'is_object', 'is_callable', 'is_iterable',
  'is_scalar', 'is_resource', 'is_a', 'is_subclass_of', 'gettype', 'settype', 'intval',
  'floatval', 'doubleval', 'strval', 'boolval', 'get_class', 'get_parent_class',
  'get_object_vars', 'get_class_methods', 'method_exists', 'property_exists',
  'class_exists', 'interface_exists', 'trait_exists', 'function_exists', 'enum_exists',
  'instanceof', 'spl_object_hash', 'spl_object_id', 'spl_autoload_register',

  // math
  'abs', 'ceil', 'floor', 'round', 'sqrt', 'pow', 'exp', 'log', 'log10', 'max', 'min',
  'rand', 'mt_rand', 'random_int', 'random_bytes', 'intdiv', 'fmod', 'number_format',
  'base_convert', 'bindec', 'decbin', 'dechex', 'hexdec', 'decoct', 'octdec', 'pi',

  // regex
  'preg_match', 'preg_match_all', 'preg_replace', 'preg_replace_callback',
  'preg_replace_callback_array', 'preg_split', 'preg_quote', 'preg_grep', 'preg_last_error',

  // date and time
  'time', 'date', 'gmdate', 'mktime', 'gmmktime', 'strtotime', 'checkdate',
  'date_default_timezone_set', 'date_default_timezone_get', 'microtime', 'hrtime', 'sleep',
  'usleep', 'date_create', 'date_diff', 'date_format',

  // filesystem
  'file_get_contents', 'file_put_contents', 'fopen', 'fclose', 'fread', 'fwrite',
  'fgets', 'feof', 'fseek', 'ftell', 'rewind', 'fflush', 'file', 'file_exists',
  'is_file', 'is_dir', 'is_readable', 'is_writable', 'is_writeable', 'mkdir', 'rmdir',
  'unlink', 'rename', 'copy', 'basename', 'dirname', 'pathinfo', 'realpath', 'glob',
  'scandir', 'opendir', 'readdir', 'closedir', 'filesize', 'filemtime', 'touch', 'chmod',
  'tempnam', 'sys_get_temp_dir', 'fputcsv', 'fgetcsv', 'readfile', 'parse_ini_file',

  // misc runtime
  'function_exists', 'call_user_func', 'call_user_func_array', 'func_get_args',
  'func_num_args', 'error_reporting', 'ini_get', 'ini_set', 'trigger_error',
  'set_error_handler', 'restore_error_handler', 'set_exception_handler', 'error_log',
  'header', 'headers_sent', 'setcookie', 'session_start', 'http_build_query',
  'parse_url', 'parse_str', 'filter_var', 'filter_input', 'version_compare', 'phpversion',
  'php_uname', 'php_sapi_name', 'memory_get_usage', 'memory_get_peak_usage', 'gc_collect_cycles',
  'ob_start', 'ob_get_clean', 'ob_get_contents', 'ob_end_clean', 'ob_end_flush',
  'flush', 'usleep', 'getenv', 'putenv', 'extension_loaded', 'gettype',
  'array_is_list', 'str_word_count', 'ctype_digit', 'ctype_alpha', 'ctype_alnum',
  'ctype_space', 'ctype_upper', 'ctype_lower', 'ctype_punct', 'ctype_xdigit',
  'gzencode', 'gzdecode', 'gzcompress', 'gzuncompress', 'hash_hmac', 'hash_equals',
  'ord', 'chr', 'pack', 'unpack', 'strspn', 'strcspn', 'substr_compare', 'assert',
  'class_alias', 'escapeshellarg', 'escapeshellcmd', 'proc_open', 'shell_exec',
  'bin2hex', 'hex2bin', 'str_shuffle', 'array_walk_recursive', 'array_replace',
  'password_hash', 'password_verify', 'openssl_encrypt', 'openssl_decrypt',
  'mail', 'curl_init', 'curl_setopt', 'curl_exec', 'curl_close', 'curl_getinfo',

  // classes and interfaces the engine and SPL provide; `new stdClass` and
  // `catch (TypeError $e)` are references like any other and would otherwise
  // sit in the unknown tier
  'stdClass', 'Closure', 'Generator', 'WeakMap', 'WeakReference', 'ArrayObject',
  'ArrayIterator', 'SplStack', 'SplQueue', 'SplObjectStorage', 'SplFixedArray',
  'SplFileObject', 'SplFileInfo', 'DirectoryIterator', 'RecursiveDirectoryIterator',
  'RecursiveIteratorIterator', 'IteratorAggregate', 'Iterator', 'ArrayAccess',
  'Countable', 'Traversable', 'JsonSerializable', 'Stringable', 'Serializable',
  'DateTime', 'DateTimeImmutable', 'DateTimeZone', 'DateInterval', 'DatePeriod',
  'Exception', 'Error', 'Throwable', 'TypeError', 'ValueError', 'ArgumentCountError',
  'ArithmeticError', 'DivisionByZeroError', 'ErrorException', 'RuntimeException',
  'LogicException', 'InvalidArgumentException', 'OutOfBoundsException',
  'OutOfRangeException', 'LengthException', 'DomainException', 'RangeException',
  'OverflowException', 'UnderflowException', 'UnexpectedValueException',
  'BadFunctionCallException', 'BadMethodCallException', 'JsonException',
  'ReflectionClass', 'ReflectionMethod', 'ReflectionFunction', 'ReflectionProperty',
  'ReflectionObject', 'ReflectionNamedType', 'ReflectionException',
];

/** Receivers that belong to the runtime rather than to the repository. */
export const PHP_GLOBALS: readonly string[] = [
  'parent', 'static',
];
