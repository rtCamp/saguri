/** Bun's text loader: `import x from './y.md' with { type: 'text' }`. */
declare module '*.md' {
  const text: string;
  export default text;
}
