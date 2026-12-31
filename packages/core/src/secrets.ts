import { createHash } from 'node:crypto';

const PREFIX =
  /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[A-Z0-9]{16})\b/g;
function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  return [...counts.values()].reduce(
    (sum, count) => sum - (count / value.length) * Math.log2(count / value.length),
    0,
  );
}
const WORD = /^(?:[a-z]+\d{0,2}|[A-Z]+\d{0,2}|(?:[A-Z][a-z]{2,})+|\d{1,4})$/;
/**
 * A long class or hook name, such as `REST_API_V2_Endpoint_Subscribers`: every
 * part is a word or a short number. A random token mixes them within a part. A
 * hyphen is not accepted, since a passphrase is written that way. A hook name
 * may also end in the ID of the one record it is for: `/key=field_5f4f109648250`.
 */
const isName = (value: string): boolean =>
  value
    .replace(/\/key=[a-z]+_[0-9a-f]{13}$/, '')
    .split(/[_/=]+/)
    .every((part) => part === '' || WORD.test(part));

export function scanSecrets(source: string): { source: string; fingerprints: string[] } {
  const values = new Set(source.match(PREFIX) ?? []);
  for (const match of source.matchAll(/(['"])([A-Za-z0-9+/=_-]{32,})\1/g)) {
    const value = match[2]!;
    if (/[A-Za-z]/.test(value) && /[0-9]/.test(value) && entropy(value) >= 4.5 && !isName(value))
      values.add(value);
  }
  if (!values.size) return { source, fingerprints: [] };
  const fingerprints: string[] = [];
  const replacement = new Map<string, string>();
  for (const value of [...values].sort()) {
    const fingerprint = `secret:sha256:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
    fingerprints.push(fingerprint);
    replacement.set(value, fingerprint);
  }
  // One pass, longest value first: a lockfile carries thousands of integrity
  // hashes, and a split/join per value rescans the whole text each time.
  const ordered = [...replacement.keys()].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // V8 rejects a pattern that joins a value over 32,767 characters, such as an
  // embedded file, with any other, so each of those gets a pattern of its own.
  const patterns = [
    ...ordered.filter((value) => value.length > 30_000).map(escape),
    ordered
      .filter((value) => value.length <= 30_000)
      .map(escape)
      .join('|'),
  ].filter(Boolean);
  return {
    source: patterns.reduce(
      (text, pattern) => text.replace(new RegExp(pattern, 'g'), (value) => replacement.get(value)!),
      source,
    ),
    fingerprints,
  };
}
