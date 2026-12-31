#!/usr/bin/env node
// Checked before any import: older Node fails on them with unrelated errors.
if (Number(process.versions.node.split('.')[0]) < 24) {
  process.stderr.write(`error: saguri needs Node 24 or newer; this is Node ${process.versions.node}\n`);
  process.exit(1);
}
(await import('node:module')).enableCompileCache();
const argv = process.argv.slice(2);
const run =
  argv[0] === 'status' && !argv.includes('--help')
    ? (args: readonly string[]) => import('./fast-status.ts').then((module) => module.fastStatus(args))
    : (await import('./index.ts')).run;

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`error: ${message}\n`);
  process.exitCode =
    typeof (error as { exitCode?: number }).exitCode === 'number'
      ? (error as { exitCode: number }).exitCode
      : 1;
}
