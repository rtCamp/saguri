import { createHash } from 'node:crypto';
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);
const isHook = (item: any) => Array.isArray(item?.handlers) && Array.isArray(item?.firedBy);

function inventoryText(item: any): string {
  if (!['plugin', 'theme'].includes(item.kind) || !item.metadata) return '';
  const meta = item.metadata;
  return ` version=${meta.version ?? 'unknown'}${meta.provenance ? ' provenance=' + meta.provenance : ''}${meta.unit_path ? ' unit=' + meta.unit_path : ''}${meta.author ? ' author=' + JSON.stringify(meta.author) : ''}`;
}

function hookText(item: any): string {
  const lines = [
    `${item.framework ? item.framework + ' ' : ''}${item.kind} ${item.name}${item.id ? ' id=' + String(item.id).slice(0, 8) : ''}${item.pattern ? ' (pattern)' : ''}`,
  ];
  const location = (record: any) =>
    record.path
      ? `${record.path}:${record.line ?? record.lineStart ?? '?'}`
      : record.external
        ? 'external'
        : 'unresolved';
  for (const field of ['handlers', 'firedBy', 'removals']) {
    if (!Array.isArray(item[field])) continue;
    const records = item[field];
    const page = item.pages?.[field];
    const label = field === 'handlers' ? 'Handlers' : field === 'removals' ? 'Removals' : 'Fired by';
    const total = item[field + 'Total'];
    lines.push(
      `${label}: ${records.length}${page ? ` shown, offset=${page.offset}, total=${page.total}${page.truncated ? ' (more on next page)' : ''}` : total !== undefined ? ` of ${total}` : ''}`,
    );
    for (const record of records) {
      const name =
        record.qname ??
        record.callback_name ??
        record.callbackName ??
        record.callback ??
        record.name ??
        '(unknown callback)';
      const attributes =
        field === 'handlers'
          ? ` priority=${record.priority ?? 10}${record.confidence !== undefined ? ' confidence=' + record.confidence : ''}${record.resolution ? ' resolution=' + record.resolution : ''}`
          : '';
      lines.push(
        `  ${location(record)} ${name}${record.id ? ' id=' + String(record.id).slice(0, 8) : ''}${attributes}`,
      );
      for (const site of record.registrations ??
        (record.registration ? [record.registration] : record.site ? [record.site] : []))
        lines.push(
          `    registered at ${site.path ?? '?'}:${site.line ?? '?'}${site.by ? ' by ' + site.by : ''}${site.scoped ? ' (scoped)' : ''}`,
        );
    }
  }
  if (item.truncated) lines.push('Hook query truncated; increase --limit or refine the hook query.');
  return lines.join('\n');
}

/** Repeated record keys and constant values appear once; row values stay intact. */
function compactRecords(items: any[]): any {
  const plain = JSON.stringify(items);
  if (items.length < 2 || items.some((item) => !item || typeof item !== 'object' || Array.isArray(item)))
    return items;
  // Match JSON's omission of undefined object properties before tabulation.
  items = JSON.parse(plain);
  const keys = Object.keys(items[0]);
  if (items.some((item) => JSON.stringify(Object.keys(item)) !== JSON.stringify(keys))) return items;
  const common = Object.fromEntries(
    keys
      .filter((key) => items.every((item) => JSON.stringify(item[key]) === JSON.stringify(items[0][key])))
      .map((key) => [key, items[0][key]]),
  );
  const columns = keys.filter((key) => !Object.hasOwn(common, key));
  const table = { common, columns, rows: items.map((item) => columns.map((key) => item[key])) };
  return JSON.stringify(table).length < plain.length ? table : items;
}

function compactResult(result: any): any {
  const key = Array.isArray(result?.items) ? 'items' : Array.isArray(result?.symbols) ? 'symbols' : null;
  const compacted = key ? { ...result, [key]: compactRecords(result[key]) } : result;
  return Array.isArray(compacted?.registrations)
    ? { ...compacted, registrations: compactRecords(compacted.registrations) }
    : compacted;
}

function symbolText(item: any, body: boolean, includePath = true, bodyHint = true): string {
  const location = `${item.path}:${item.lineStart}-${item.lineEnd}`;
  const lines = [
    `${includePath ? location : `${item.lineStart}-${item.lineEnd}`} ${item.qname ?? item.name} id=${String(item.id).slice(0, 8)}`,
  ];
  const inline = body && item.inlineSource;
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  if (item.signature && (!inline || !normalize(inline).startsWith(normalize(item.signature))))
    lines.push(item.signature);
  if (item.summary) lines.push(item.summary);
  if (item.why) lines.push(item.why);
  if (Array.isArray(item.windows)) {
    lines.push(
      `Excerpt: ${item.shownLines}/${item.totalLines} lines; ${item.totalMatches} matching lines. Omitted lines are not evidence of absence.`,
    );
    for (const window of item.windows) {
      lines.push(`lines ${window.lineStart}-${window.lineEnd}:`);
      lines.push(
        ...window.source
          .split('\n')
          .map((line: string, index: number) => `${window.lineStart + index}: ${line}`),
      );
    }
    if (!item.windows.length)
      lines.push(
        item.totalMatches
          ? 'Matching line exceeds the budget; increase --budget.'
          : 'No literal match in this declaration; try other terms.',
      );
    if (item.continueFrom)
      lines.push(
        `Range continues: sgr source ${String(item.id).slice(0, 8)} --lines ${item.continueFrom}-${item.continueTo}, or narrow with --find.`,
      );
    else if (item.truncated)
      lines.push('Matching context truncated; refine --find or increase --budget/--lines.');
  }
  if (body) {
    if (item.inlineSource)
      lines.push(
        ...item.inlineSource
          .split('\n')
          .map((line: string, index: number) => `${item.lineStart + index}: ${line}`),
      );
    else if (item.outline?.full !== undefined) {
      if (item.outline.signatureEnd)
        lines.push(
          `Signature lines ${item.lineStart}-${item.outline.signatureEnd} omitted (parameter declarations); body:`,
        );
      lines.push(
        ...item.outline.full
          .split('\n')
          .map((line: string, index: number) => `${item.outline.fullStart + index}: ${line}`),
      );
    } else if (item.outline?.lines?.length) {
      lines.push(
        `Outline (${item.outline.lines.length} of ${item.lineEnd - item.lineStart + 1} lines: branches, exits, calls). Read only the lines you need: sgr source ${String(item.id).slice(0, 8)} --lines <start>-<end> or --find "<identifier>".`,
      );
      lines.push(...item.outline.lines.map((entry: any) => `${entry.line}: ${entry.text}`));
    } else if (bodyHint)
      lines.push(
        `Body not stored; sgr source ${String(item.id).slice(0, 8)} --find "<identifier>|<identifier>", --lines <start>-<end> or --tail.`,
      );
  }
  return lines.join('\n');
}

/** Hook callbacks a symbol registers or removes, appended to refs and trace text. */
function registrationText(result: any): string {
  if (
    !Array.isArray(result?.registrations) ||
    (!result.registrations.length && !result.registrationsTruncated)
  )
    return '';
  const total = result.registrationsTotal ?? result.registrations.length;
  const lines = [
    `Registrations: ${result.registrations.length}${total > result.registrations.length ? ` of ${total}` : ''}`,
  ];
  const traced =
    new Set(result.registrations.map((r: any) => r.registeredBy)).size > 1 ||
    Array.isArray(result?.diagnostics?.reasons);
  for (const r of result.registrations) {
    if (r.role === 'fires') {
      lines.push(
        `  fires ${r.hookKind} ${r.hook}${r.pattern ? ' (pattern)' : ''} at ${r.path ?? '?'}:${r.line ?? '?'}${traced && r.registeredByQname ? ' by ' + r.registeredByQname : ''}`,
      );
      continue;
    }
    const callback = r.callbackQname ?? r.callback ?? '(no callback)';
    const where = r.callbackPath ? ` (${r.callbackPath}:${r.callbackLine ?? '?'})` : '';
    const extra = `${r.priority !== null && r.priority !== undefined ? ' priority=' + r.priority : ''}${r.resolution && r.resolution !== 'local' ? ' resolution=' + r.resolution : ''}`;
    lines.push(
      `  ${r.role} ${r.hookKind} ${r.hook}${r.pattern ? ' (pattern)' : ''} -> ${callback}${where}${extra} at ${r.path ?? '?'}:${r.line ?? '?'}${traced && r.registeredByQname ? ' by ' + r.registeredByQname : ''}`,
    );
  }
  if (result.registrationsTruncated)
    lines.push(
      'Registrations truncated; raise --budget or --limit, or ask about one hook with sgr hook <name>.',
    );
  return lines.join('\n');
}

/** Hooks, routes and shortcodes that reach a callback, appended to refs --callers. */
function dispatchedText(result: any): string {
  if (!Array.isArray(result?.dispatchedBy) || !result.dispatchedBy.length) return '';
  const lines = [
    `Dispatched${result.dispatchedTo ? ' to ' + result.dispatchedTo : ''} by: ${result.dispatchedBy.length}`,
  ];
  for (const d of result.dispatchedBy)
    lines.push(
      `  ${d.framework} ${d.entityKind} ${d.entity}${d.registeredByQname ? ' registered by ' + d.registeredByQname : ''}${d.path ? ` at ${d.path}:${d.line ?? '?'}` : ''}${d.dispatch === 'override' ? ` (override dispatch, confidence=${d.confidence})` : ''}`,
    );
  return lines.join('\n');
}

/** An entity's handlers, under its line in an entity listing. */
function handlerLines(item: any): string {
  const used =
    Array.isArray(item?.usedBy) && item.usedBy.length
      ? '\n' +
        item.usedBy
          .map((u: any) => `    <- ${u.edge.split(':').pop()} by ${u.qname} ${u.path}:${u.line}`)
          .join('\n')
      : '';
  if (!Array.isArray(item?.handlers) || !item.handlers.length) return used;
  return (
    used +
    '\n' +
    item.handlers
      .map(
        (h: any) =>
          `    -> ${h.qname} ${h.path}:${h.line}${h.role ? ' (' + h.role + ')' : ''}${h.dispatch === 'override' ? ` (override dispatch, confidence=${h.confidence})` : ''}`,
      )
      .join('\n')
  );
}

function textResult(result: any, body: boolean): string {
  if (result?.path && result.lineStart !== undefined && result.lineEnd !== undefined)
    return symbolText(result, body);
  const symbols = Array.isArray(result?.symbols);
  const items = symbols ? result.symbols : Array.isArray(result?.items) ? result.items : null;
  if (!items) return JSON.stringify(result);
  let text: string;
  if (symbols) {
    let previousPath: string | undefined;
    text = items
      .map((item: any) => {
        const path = item.path === previousPath ? '' : item.path + '\n';
        previousPath = item.path;
        return path + symbolText(item, true, false, false);
      })
      .join('\n\n');
    const missing = items
      .filter((item: any) => !item.inlineSource && !item.outline)
      .map((item: any) => String(item.id).slice(0, 8));
    if (missing.length)
      text += `\nBodies not stored: ${missing.join(',')}. Use sgr source <id> --find "<identifier>|<identifier>", --lines <start>-<end> or --tail.`;
    if (result.hooks?.length) text += '\nHooks: ' + JSON.stringify(compactRecords(result.hooks));
    if (Array.isArray(result.reaches) && result.reaches.length)
      text +=
        '\nReaches:' +
        result.reaches.map((r: any) => `\n  ${r.from} -${r.edge}-> ${r.qname} ${r.path}:${r.line}`).join('');
    if (Array.isArray(result.wiring) && result.wiring.length) {
      // Named entities first, as lines: what registers, renders or binds each one.
      text +=
        '\nWiring:' +
        result.wiring
          .map(
            (entity: any) =>
              `\n  ${entity.framework} ${entity.kind} ${entity.name}${entity.path ? ` (${entity.path}${entity.line ? ':' + entity.line : ''})` : ''}${entity.symbols.map((s: any) => `\n    ${s.direction === 'in' ? '<-' : '->'} ${s.edge} ${s.qname} ${s.path}:${s.line}`).join('')}`,
          )
          .join('');
    } else if (result.entities?.length)
      text += '\nEntities: ' + JSON.stringify(compactRecords(result.entities));
  } else if (result.path === true) {
    // A path is an order, not a set: one step per line, with how it was reached.
    text = items
      .map(
        (item: any, index: number) =>
          `${index === 0 ? '  ' : `  -${item.via ?? '?'} ${item.confidence !== undefined ? Number(item.confidence).toFixed(2) : ''}-> `}${item.kind ?? ''} ${item.qname ?? item.name ?? ''}${item.path ? ` ${item.path}:${item.line ?? item.lineStart ?? '?'}` : ''} id=${String(item.id ?? '').slice(0, 8)}`,
      )
      .join('\n');
  } else if (items.every(isHook)) {
    text = items.map(hookText).join('\n\n');
  } else {
    const groups = new Map<string, any[]>();
    // A platform leaf (`platform:<id>:<qname>`) has no file and no id to query further.
    const leaf = (item: any) => typeof item.id === 'string' && item.id.startsWith('platform:') && !item.path;
    for (const item of items) {
      const path = leaf(item)
        ? `(platform ${item.id.split(':')[1]}, not in this index)`
        : (item.path ?? '(graph)');
      groups.set(path, [...(groups.get(path) ?? []), item]);
    }
    text = [...groups]
      .map(
        ([path, group]) =>
          `${path}\n${group.map((item) => (leaf(item) ? `  ${item.kind ?? ''} ${item.qname}` : `  ${item.line ?? item.lineStart ?? 0} ${item.kind ?? ''} ${item.qname ?? item.name ?? item.id ?? ''} id=${String(item.id ?? '').slice(0, 8)}${item.dispatch === 'override' ? ` (override dispatch, confidence=${item.confidence})` : ''}${item.type === 'reads' ? ' (names it, does not call it)' : ''}${typeof item.type === 'string' && item.type.includes(':') ? ` (${item.type.split(':')[1]}, confidence=${item.confidence})` : ''}${inventoryText(item)}${item.signature ? ' ' + item.signature : ''}${item.summary ? ' — ' + item.summary : ''}${handlerLines(item)}`)).join('\n')}`,
      )
      .join('\n');
  }
  const registrations = registrationText(result);
  if (registrations) text = text ? text + '\n' + registrations : registrations;
  if (Array.isArray(result?.subclasses) && result.subclasses.length) {
    const lines = [`Subclassed by: ${result.subclasses.length}`];
    for (const c of result.subclasses) {
      lines.push(`  ${c.path}:${c.line} ${c.qname} extends ${c.extends} id=${String(c.id).slice(0, 8)}`);
      for (const m of c.methods) lines.push(`    ${m.path}:${m.line} ${m.qname}`);
    }
    text = text ? text + '\n' + lines.join('\n') : lines.join('\n');
  }
  if (Array.isArray(result?.overriddenBy) && result.overriddenBy.length) {
    const lines = [
      `Overridden or implemented by: ${result.overriddenBy.length}`,
      ...result.overriddenBy.map(
        (o: any) => `  ${o.path}:${o.line} ${o.qname} id=${String(o.id).slice(0, 8)}`,
      ),
    ];
    text = text ? text + '\n' + lines.join('\n') : lines.join('\n');
  }
  const dispatched = dispatchedText(result);
  if (dispatched) text = text ? text + '\n' + dispatched : dispatched;
  if (Array.isArray(result?.unresolved) && result.unresolved.length) {
    const unresolved = `Unresolved (not in this index): ${result.unresolved.map((u: any) => `${u.call}:${u.line}`).join(', ')}`;
    text = text ? text + '\n' + unresolved : unresolved;
  }
  if (result.error) text = text ? text + '\n' + result.error : result.error;
  if (result.truncated) text += `\n+more, cursor=${result.cursor ?? 'narrow-query'}`;
  return text;
}

export function formatResult(
  value: any,
  options: { json: boolean; compact?: boolean; budget?: number; cursor?: string; body?: boolean },
): { text: string; truncated: boolean } {
  if (options.json && options.compact) throw new Error('use either --json or --compact');
  if (options.budget !== undefined && (!Number.isFinite(options.budget) || options.budget <= 0))
    throw new Error('--budget must be a positive number');
  const cap = Math.min(24_000, Math.max(512, Math.floor(options.budget ?? 3000) * 3));
  if (!options.body && value && !Array.isArray(value) && 'inlineSource' in value)
    value = { ...value, inlineSource: undefined, outline: undefined };
  const key = Array.isArray(value)
    ? null
    : Array.isArray(value?.items)
      ? 'items'
      : Array.isArray(value?.symbols)
        ? 'symbols'
        : null;
  const list = Array.isArray(value) ? value : key ? value[key] : null;
  const stamp = digest(value);
  let offset = 0;
  let parts: Record<string, number> = {};
  if (options.cursor) {
    try {
      const cursor = JSON.parse(Buffer.from(options.cursor, 'base64url').toString());
      if (cursor.stamp !== stamp) throw new Error();
      offset = cursor.offset;
      parts = cursor.parts ?? {};
      if (
        !Number.isInteger(offset) ||
        offset < 0 ||
        !parts ||
        typeof parts !== 'object' ||
        Object.values(parts).some((position) => !Number.isInteger(position) || Number(position) < 0)
      )
        throw new Error();
    } catch {
      throw new Error('invalid or stale cursor; repeat the query without --cursor');
    }
  }
  let result: any = value;
  const measure = (next: any, item: any) =>
    options.json
      ? JSON.stringify(next).length
      : isHook(item)
        ? Math.max(
            JSON.stringify(options.compact ? compactResult(next) : next).length,
            textResult(next, options.body === true).length,
          )
        : options.compact
          ? JSON.stringify(compactResult(next)).length
          : textResult(next, options.body === true).length;
  if (list && !Array.isArray(value) && Array.isArray(value?.registrations)) {
    // The first relation must still fit beside the registrations, or the
    // cursor would hand back the same empty page forever.
    const first = list[offset];
    const fits = (candidate: any) =>
      first === undefined || measure({ ...candidate, [key!]: [first] }, first) <= cap - 256;
    value = fitRegistrations(value, options, cap, offset === 0 && !Object.keys(parts).length, fits);
  }
  if (list) {
    const response: any[] = [];
    let nextOffset = offset;
    let nextParts: Record<string, number> = {};
    for (let index = offset; index < list.length; index++) {
      const item = list[index];
      const next = Array.isArray(value)
        ? { items: [...response, item], total: list.length }
        : { ...value, [key!]: [...response, item] };
      const size = measure(next, item);
      if (Object.keys(parts).length || size > cap - 256) {
        if (!response.length && item && isHook(item)) {
          const page = nestedPage(item, parts, cap - 320);
          if (page) {
            response.push(page.page);
            if (page.complete) nextOffset = index + 1;
            else {
              nextOffset = index;
              nextParts = page.next;
            }
          }
        }
        break;
      }
      response.push(item);
      nextOffset = index + 1;
    }
    const truncated = nextOffset < list.length || value?.truncated === true;
    result = {
      ...(Array.isArray(value) ? {} : value),
      [key ?? 'items']: response,
      total: value?.total ?? list.length,
      truncated,
      cursor:
        nextOffset < list.length
          ? Buffer.from(JSON.stringify({ stamp, offset: nextOffset, parts: nextParts })).toString('base64url')
          : null,
    };
    if (!response.length && nextOffset < list.length)
      result.error = 'An item exceeds the response budget; increase --budget or narrow the query.';
  }
  let text = options.json
    ? JSON.stringify(result)
    : options.compact
      ? JSON.stringify(compactResult(result))
      : textResult(result, options.body === true);
  if (text.length > cap) {
    result = {
      truncated: true,
      error: 'Result exceeds the response budget; narrow the query.',
      preview: text.slice(0, Math.max(100, Math.floor(cap / 2))),
    };
    text = JSON.stringify(result);
  }
  return { text: text + '\n', truncated: result?.truncated === true };
}

/**
 * Registrations ride along with refs and trace answers, so they must never
 * crowd the relations out: they get at most half the budget, always leave
 * room for the first relation, appear on the first page only (later cursor pages leave the fields out), and say when they were cut.
 */
function fitRegistrations(
  value: any,
  options: { json: boolean; compact?: boolean; body?: boolean },
  cap: number,
  first: boolean,
  fits: (candidate: any) => boolean,
): any {
  const all = value.registrations;
  const total = value.registrationsTotal ?? all.length;
  if (!first) {
    const { registrations: _r, registrationsTotal: _t, registrationsTruncated: _c, ...rest } = value;
    return rest;
  }
  const size = (registrations: any[]) => {
    const probe = { registrations, registrationsTotal: total, registrationsTruncated: true };
    return options.json || options.compact ? JSON.stringify(probe).length : registrationText(probe).length;
  };
  let kept = all.length;
  const page = (count: number) =>
    count === all.length
      ? value
      : { ...value, registrations: all.slice(0, count), registrationsTruncated: true };
  while (kept > 0 && (size(all.slice(0, kept)) > cap / 2 || !fits(page(kept)))) kept--;
  if (fits(page(kept))) return page(kept);
  // Even empty fields would push the first relation out: answer as before.
  const { registrations: _r, registrationsTotal: _t, registrationsTruncated: _c, ...rest } = value;
  return rest;
}

function nestedPage(item: any, positions: Record<string, number>, cap: number) {
  const fields = Object.keys(item).filter((key) => Array.isArray(item[key]));
  if (!fields.length) return null;
  const page: any = { ...item, pages: {} };
  const next: Record<string, number> = {};
  for (const field of fields) {
    const offset = positions[field] ?? 0;
    if (!Number.isInteger(offset) || offset < 0 || offset > item[field].length)
      throw new Error('invalid nested cursor');
    next[field] = offset;
    page[field] = [];
    page.pages[field] = { offset, total: item[field].length, truncated: offset < item[field].length };
  }
  const size = () => Math.max(JSON.stringify(page).length, isHook(page) ? hookText(page).length : 0);
  if (size() > cap) return null;
  let added = 0;
  for (const field of fields) {
    for (let index = next[field]!; index < item[field].length; index++) {
      page[field].push(item[field][index]);
      if (size() > cap) {
        page[field].pop();
        break;
      }
      next[field] = index + 1;
      added++;
    }
    page.pages[field].truncated = next[field]! < item[field].length;
  }
  const complete = fields.every((field) => next[field] === item[field].length);
  return added || complete ? { page, next, complete } : null;
}
