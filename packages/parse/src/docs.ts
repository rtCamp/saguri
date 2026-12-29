export interface DocFields {
  summary: string;
  description: string;
  params: { name: string; type: string; description: string }[];
  returns: string[];
  throws: string[];
  since: string[];
  deprecated: string[];
  see: string[];
  example: string[];
  type: string[];
}
/** Replaces each `open...close` span in one pass; a single regex backtracks quadratically when `close` is missing. */
function replaceSpans(text: string, open: RegExp, close: string, replace: (inner: string) => string): string {
  const parts = text.split(close);
  const tail = parts.pop()!;
  return (
    parts
      .map((part) => {
        const start = open.exec(part);
        return start
          ? part.slice(0, start.index) + replace(part.slice(start.index + start[0].length))
          : part + close;
      })
      .join('') + tail
  );
}
const plain = (text: string) =>
  replaceSpans(
    replaceSpans(text, /</, '>', () => ''),
    /\{@(?:link|code)\s(?=[^])/,
    '}',
    (inner) => inner.trimStart() || inner.slice(-1),
  )
    .replace(/[`*_]/g, '')
    .trim();
/** Text after a tag or name without leading space, or null when it holds a stray line terminator. */
const rest = (text: string): string | null => {
  const body = text.trimStart();
  return /[\r\n\u2028\u2029]/.test(body) ? null : body;
};
/** `@param {string} name - text`, or `:param name: text` with the name put back in front. */
function addParameter(result: DocFields, body: string): void {
  const parameter = body.match(/^(?:\{([^}]+)\}\s*|([\\\w|\[\]?<>]+)\s+(?=\$))?(\$?[\w.]+|\[[^\]]+\])/);
  const text = parameter && rest(body.slice(parameter[0].length).trimStart().replace(/^-/, ''));
  if (parameter && text !== null)
    result.params.push({
      name: parameter[3]!.replace(/^\$|[\[\]]/g, '').split('=')[0]!,
      type: parameter[1] ?? parameter[2] ?? '',
      description: plain(text),
    });
}

/** Any other tag, into the list that collects it. */
function addTag(result: DocFields, tag: string, body: string): void {
  const key =
    (
      { return: 'returns', throws: 'throws', raise: 'throws', raises: 'throws', var: 'type' } as Record<
        string,
        string
      >
    )[tag] ?? tag;
  if (key in result && Array.isArray(result[key as keyof DocFields]) && key !== 'params')
    (result[key as keyof DocFields] as string[]).push(plain(body));
}

/** One line of an `Args:` or `Parameters` section, or more text for the one before it. */
function addSectionParameter(result: DocFields, line: string, numpyStyle: boolean): void {
  const numpy = numpyStyle ? line.match(/^(\w+)\s*:/) : null;
  const numpyType = numpy && rest(line.slice(numpy[0].length));
  if (numpy && numpyType) {
    result.params.push({ name: numpy[1]!, type: numpyType, description: '' });
    return;
  }
  // `name (type): text`, `name: type: text` or `name: text`.
  const parameter = line.match(/^(\w+)\s*(?:\(([^)]+)\)\s*)?:/);
  let after = line.slice(parameter?.[0].length),
    type = parameter?.[2] ?? '';
  const colon = type ? -1 : after.indexOf(':');
  if (colon > 0) {
    type = after.slice(0, colon).trimStart() || after[colon - 1]!;
    after = after.slice(colon + 1);
  }
  const text = parameter && rest(after);
  if (parameter && text !== null) result.params.push({ name: parameter[1]!, type, description: plain(text) });
  else if (line && result.params.length) result.params.at(-1)!.description += ` ${plain(line)}`;
}

const SECTION_FIELDS = {
  raises: 'throws',
  examples: 'example',
  'see also': 'see',
  returns: 'returns',
} as const;

export function parseDoc(doc: string | undefined | null): DocFields {
  const result: DocFields = {
    summary: '',
    description: '',
    params: [],
    returns: [],
    throws: [],
    since: [],
    deprecated: [],
    see: [],
    example: [],
    type: [],
  };
  if (!doc) return result;
  const lines = doc
    .replace(/^\s*\/\*\*?/, '')
    .replace(/\*\/\s*$/, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, '').trimEnd());
  const description: string[] = [];
  let section = '';
  let tag = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (/^(Args|Arguments|Parameters|Returns|Raises|Examples|See Also)\s*:?$/i.test(line)) {
      section = line.replace(/:$/, '').toLowerCase();
      if (/^-+$/.test(lines[i + 1]?.trim() ?? '')) i++;
      continue;
    }
    if (/^-+$/.test(line)) continue;
    const at = line.match(/^@(\w+)/);
    const field = line.match(/^:(param|type|returns?|raises?)([^:]*):/);
    const marker = at ?? field;
    const body = marker && rest(line.slice(marker[0].length));
    if (marker && body !== null) {
      tag = marker[1]!.toLowerCase();
      const name = field?.[2]!.trimStart();
      if (tag === 'param') {
        addParameter(result, field ? `${name} ${body}` : body);
      } else {
        if (tag === 'type' && field) {
          const parameter = result.params.find((param) => param.name === name!.trim());
          if (parameter) parameter.type = body;
        }
        addTag(result, tag, body);
      }
      continue;
    }
    if (section === 'args' || section === 'arguments' || section === 'parameters') {
      addSectionParameter(result, line, section === 'parameters');
    } else if (section) {
      if (line) result[SECTION_FIELDS[section as keyof typeof SECTION_FIELDS]].push(plain(line));
    } else if (!tag) description.push(line);
    else if (tag === 'example' && line) result.example.push(line);
  }
  result.description = plain(description.join('\n')).trim();
  const paragraph = result.description.split(/\n\s*\n/)[0]?.replace(/\s+/g, ' ') ?? '';
  const sentence = paragraph.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? paragraph;
  result.summary = sentence.length > 140 ? sentence.slice(0, 137).replace(/\s+\S*$/, '') + '…' : sentence;
  return result;
}
export function docDrift(fields: DocFields, signature: string | undefined): boolean {
  if (!fields.params.length || !signature) return false;
  const parameters = signature.slice(signature.indexOf('(') + 1, signature.lastIndexOf(')'));
  return fields.params.some(
    (param) =>
      !new RegExp(`(?:^|[^\\w])\\$?${param.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^\\w])`).test(
        parameters,
      ),
  );
}
