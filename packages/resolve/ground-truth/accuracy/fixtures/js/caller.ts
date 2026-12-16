import {JsReader} from './reader.js';
import {slug as alias} from './helpers.js';
import {renamed} from './barrel.js';
export function js_typed(reader: JsReader) {
  reader.read(); // case:js_typed
}
export function js_new() {
  return new JsReader(); // case:js_new
}
export function js_alias() {
  return alias(); // case:js_alias
}
export function js_barrel() {
  return renamed(); // case:js_barrel
}
export function js_unknown(reader: any) {
  reader.read(); // case:js_unknown
}
export function js_runtime() {
  console.log('x'); // case:js_runtime
}
export function js_missing_import() {
  return library_only(); // case:js_missing_import
}
export function js_missing_type() {
  return new JsHidden(); // case:js_missing_type
}
export function js_missing_static() {
  return JsHidden.ping(); // case:js_missing_static
}
