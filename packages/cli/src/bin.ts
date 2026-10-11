#!/usr/bin/env node
import { enableCompileCache } from 'node:module';
enableCompileCache();
const argv = process.argv.slice(2);
const run = argv[0] === 'status' && !argv.includes('--help')
  ? (args: readonly string[]) => import('./fast-status.ts').then((module) => module.fastStatus(args))
  : (await import('./index.ts')).run;

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`error: ${message}\n`);
  process.exitCode = typeof (error as { exitCode?: number }).exitCode === 'number' ? (error as { exitCode: number }).exitCode : 1;
}
