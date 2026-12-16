<?php
function php_typed(PhpReader $reader) {
  $reader->read(); // case:php_typed
}
function php_returns() {
  php_make()->read(); // case:php_returns
}
function php_unknown($reader) {
  $reader->read(); // case:php_unknown
}
function php_builtin() {
  strlen('x'); // case:php_builtin
}
function php_cross_language() {
  python_only(); // case:php_cross_language
}
