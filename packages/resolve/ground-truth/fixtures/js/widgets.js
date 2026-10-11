// No imports: these are bare names the ladder has to place by matching, which
// is where the argument count is the only evidence there is.
export function layout(el) {
  // Three arguments. lib/legacy.js declares one parameter and no `arguments`,
  // so it is not this.
  measure(el, 10, 20);

  // Two arguments, and both declarations accept two: lib/legacy.js declares
  // exactly two, and lib/measure.js declares none but reads `arguments`. The
  // count separates nothing, so this stays a candidate list.
  render(el, {});
}
