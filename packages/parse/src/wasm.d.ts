/** Grammar imports use `with { type: 'file' }`, which Bun resolves to a path
 *  string at runtime and embeds into `bun build --compile` output. */
declare module '*.wasm' {
  const path: string;
  export default path;
}
