export interface DocFields {
  summary: string; description: string; params: { name: string; type: string; description: string }[];
  returns: string[]; throws: string[]; since: string[]; deprecated: string[]; see: string[]; example: string[]; type: string[];
}
const plain = (text: string) => text.replace(/<[^>]*>/g, '').replace(/\{@(?:link|code)\s+([^}]+)\}/g, '$1').replace(/[`*_]/g, '').trim();
export function parseDoc(doc: string | undefined | null): DocFields {
  const result: DocFields = { summary: '', description: '', params: [], returns: [], throws: [], since: [], deprecated: [], see: [], example: [], type: [] };
  if (!doc) return result;
  const lines = doc.replace(/^\s*\/\*\*?/, '').replace(/\*\/\s*$/, '').split('\n').map((line) => line.replace(/^\s*\*\s?/, '').trimEnd());
  const description: string[] = [];
  let section = ''; let tag = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (/^(Args|Arguments|Parameters|Returns|Raises|Examples|See Also)\s*:?$/i.test(line)) { section = line.replace(/:$/, '').toLowerCase(); if (/^-+$/.test(lines[i + 1]?.trim() ?? '')) i++; continue; }
    if (/^-+$/.test(line)) continue;
    const match = line.match(/^@(\w+)\s*(.*)$/);
    const rest = line.match(/^:(param|type|returns?|raises?)\s*([^:]*):\s*(.*)$/);
    if (match || rest) {
      tag = (match?.[1] ?? rest?.[1] ?? '').toLowerCase();
      let body = match?.[2] ?? rest?.[3] ?? '';
      if (tag === 'param') {
        if (rest) body = `${rest[2]} ${body}`;
        const parameter = body.match(/^(?:\{([^}]+)\}\s*|([\\\w|\[\]?<>]+)\s+(?=\$))?(\$?[\w.]+|\[[^\]]+\])\s*-?\s*(.*)$/);
        if (parameter) result.params.push({ name: parameter[3]!.replace(/^\$|[\[\]]/g, '').split('=')[0]!, type: parameter[1] ?? parameter[2] ?? '', description: plain(parameter[4] ?? '') });
      } else {
        if (tag === 'type' && rest) {const parameter=result.params.find((param)=>param.name===rest[2]!.trim());if(parameter)parameter.type=body;}
        const key = ({ return: 'returns', throws: 'throws', raise: 'throws', raises: 'throws', var: 'type' } as Record<string, string>)[tag] ?? tag;
        if (key in result && Array.isArray(result[key as keyof DocFields]) && key !== 'params') (result[key as keyof DocFields] as string[]).push(plain(body));
      }
      continue;
    }
    if (section === 'args' || section === 'arguments' || section === 'parameters') {
      const numpy=section==='parameters'?line.match(/^(\w+)\s*:\s*(.+)$/):null;
      if(numpy){result.params.push({name:numpy[1]!,type:numpy[2]!,description:''});continue;}
      const parameter = line.match(/^(\w+)(?:\s*\(([^)]+)\)|\s*:\s*([^:]+))?\s*:\s*(.*)$/) ?? line.match(/^(\w+)\s*:\s*(.+)$/);
      if (parameter) result.params.push({ name: parameter[1]!, type: parameter[2] ?? parameter[3] ?? '', description: plain(parameter[4] ?? '') });
      else if (line && result.params.length) result.params.at(-1)!.description += ` ${plain(line)}`;
    } else if (section) {
      const key = section === 'raises' ? 'throws' : section === 'examples' ? 'example' : section === 'see also' ? 'see' : 'returns';
      if (line) result[key].push(plain(line));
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
  return fields.params.some((param) => !new RegExp(`(?:^|[^\\w])\\$?${param.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^\\w])`).test(parameters));
}
