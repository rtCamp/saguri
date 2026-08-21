export function highlight(root) {
  // jQuery's `find`, on a jQuery object. jQuery is not in the index, and the
  // only `find` that is belongs to an object literal in another file.
  return $(root).find('.item');
}
