/**
 * Whether a file is machine-generated rather than written.
 *
 * Two signals, both about the file rather than about where it sits: the naming
 * convention every bundler uses, and line geometry -- generated output has no
 * reason to wrap. A hand-written file with one very long line is possible and
 * would cost its own symbols; a bundle mistaken for source costs every *other*
 * file's resolution, because its minified identifiers join the candidate set for
 * every name in the repository.
 */
export function isGenerated(path: string, source: string): boolean {
  if (/\.min\.[a-z]+$/i.test(path) || /[.-](bundle|packed|compiled)\.[a-z]+$/i.test(path)) return true;
  if (/\.map$/i.test(path)) return true;

  // Cheap geometry, on a prefix: a bundle declares itself in its first lines.
  //
  // Both conditions matter, and the second was learned the hard way. One very
  // long line is normal in hand-written code -- WordPress's
  // twentytwentyone/block-patterns.php has a 6,808-character line of pattern
  // markup, and SimplePie's Parser.php a 6,618-character regex, and skipping
  // either would silently drop real source. What a bundle has is long lines
  // *throughout*: d3.js averages 32,000 characters per line where those two
  // average 147 and 52.
  const head = source.slice(0, 64_000);
  const lines = head.split('\n');
  if (lines.length < 2) return head.length > 5_000;

  const lengths = lines.map((line) => line.length).sort((a, b) => a - b);
  const longest = lengths[lengths.length - 1]!;
  const median = lengths[Math.floor(lengths.length / 2)]!;
  // The median, not the average: one enormous line drags an average past any
  // threshold, and the whole point is to keep a file that has exactly one.
  // Erring toward parsing is deliberate -- a bundle this misses is caught by its
  // name, while a source file this skips disappears without a trace.
  return longest > 5_000 && median > 1_000;
}
