import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Call, Facts } from '../../support/src/facts.ts';
import { methodReturnsString, nearestMethod } from '../../support/src/php-source.ts';

/**
 * `WP_CLI::add_command( 'tool', 'Tool_Command' )` with a class: WP-CLI makes
 * each public method a subcommand, `wp tool list-providers` for
 * `list_providers()` or the name its `@subcommand` tag gives. One entity per
 * subcommand, dispatching to its method.
 */
export function classSubcommands(
  facts: Facts,
  command: string,
  classId: string,
  site: { path: string; line: number },
): void {
  const raw = facts.db.db;
  const cls = raw.prepare("SELECT qname FROM symbols WHERE id = ? AND kind = 'class'").get(classId) as
    | { qname: string }
    | undefined;
  if (!cls) return;
  const methods = raw
    .prepare(
      `SELECT id, name, doc, meta FROM symbols WHERE kind = 'method' AND substr(qname, 1, ?) = ? AND instr(substr(qname, ?), '::') = 0 ORDER BY line_start`,
    )
    .all(cls.qname.length + 2, `${cls.qname}::`, cls.qname.length + 3) as {
    id: string;
    name: string;
    doc: string | null;
    meta: string;
  }[];
  for (const method of methods) {
    // WP-CLI's rule: public, non-static, not a magic `__` method (its CommandFactory).
    if (
      method.name.startsWith('__') ||
      /"visibility":"(?:private|protected)"/.test(method.meta) ||
      /"static":true/.test(method.meta)
    )
      continue;
    const tagged = /@subcommand\s+([\w-]+)/.exec(method.doc ?? '')?.[1];
    const sub = tagged ?? method.name.replace(/_/g, '-');
    const node = facts.entity('cli_command', `${command} ${sub}`, method.id, site);
    facts.edge(node, method.id, 'dispatches', 0.9);
    facts.entry(method.id, 'cli_command');
  }
}

/** `WP_CLI` and `\WP_CLI` are the same class. */
export const isWpCli = (receiver: string | null) => receiver?.replace(/^\\/, '') === 'WP_CLI';

/**
 * `WP_CLI::add_command( "prefix {$name}", $command['callback'] )` over a table
 * the registrar builds from a class list:
 * `$carry[ $class::get_name() ] = [ 'callback' => [ $class, 'run' ] ]` for
 * each `X::class` its file lists. Each listed class whose name method returns
 * a literal gives one command, handled by its own callback method. Read from
 * the registrar's source rather than followed through the data flow, so the
 * edges are at 0.6 and the entity is marked `inferred`.
 */
export function listedCommands(call: Call, facts: Facts, root: string): void {
  const segments = (call.args[0] as { kind?: string; segments?: string[] } | undefined)?.segments;
  if (call.args[0]?.kind !== 'pattern' || !segments || segments.length !== 2 || segments[1] !== '*') return;
  const callback = /^\$\w+\[\s*['"](\w+)['"]\s*\]$/.exec(String(call.args[1]?.value ?? ''));
  if (!callback) return;
  const raw = facts.db.db;
  const owner = raw.prepare('SELECT qname, name FROM symbols WHERE id = ?').get(call.owner) as
    | { qname: string; name: string }
    | undefined;
  if (!owner?.qname.endsWith(`::${owner.name}`)) return;
  const ownerClass = owner.qname.slice(0, -owner.name.length - 2);
  const namespace = ownerClass.includes('\\') ? ownerClass.slice(0, ownerClass.lastIndexOf('\\')) : '';
  let source: string;
  try {
    source = readFileSync(join(root, call.path), 'utf8');
  } catch {
    return;
  }
  // `[ $class::get_name() ] = [` names the variable and the name method.
  const keyed = /\[\s*\$(\w+)::(\w+)\(\s*\)\s*\]\s*=\s*(?:\[|array\s*\()/.exec(source);
  if (!keyed) return;
  const variable = keyed[1]!,
    nameMethod = keyed[2]!;
  // `'callback' => [ $class, 'run' ]` names the handler method.
  const handler = new RegExp(
    `['"]${callback[1]}['"]\\s*=>\\s*(?:\\[|array\\s*\\()\\s*\\$${variable}\\s*,\\s*['"](\\w+)['"]`,
  ).exec(source);
  if (!handler) return;
  const findClass = raw.prepare("SELECT qname FROM symbols WHERE name = ? AND kind = 'class'");
  for (const match of source.matchAll(/([A-Za-z_\\][\w\\]*)::class\b/g)) {
    const written = match[1]!.replace(/^\\/, '');
    const candidates = findClass.all(written.split('\\').pop()!) as { qname: string }[];
    const listed =
      candidates.find((c) => c.qname === written || c.qname === `${namespace}\\${written}`) ??
      (candidates.length === 1 && candidates[0]!.qname.endsWith(written) ? candidates[0] : undefined);
    if (!listed) continue;
    const nameId = nearestMethod(raw, listed.qname, nameMethod);
    const suffix = nameId ? methodReturnsString(raw, root, nameId) : null;
    const target = nearestMethod(raw, listed.qname, handler[1]!);
    if (suffix === null || !target) continue;
    const node = facts.entity('cli_command', `${segments[0]}${suffix}`, call.owner, {
      path: call.path,
      line: call.line,
      inferred: true,
    });
    facts.edge(call.owner, node, 'registers', 0.6, { path: call.path, line: call.line });
    facts.edge(node, target, 'dispatches', 0.6, { inferred: true });
    facts.entry(target, 'cli_command');
  }
}
