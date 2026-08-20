#!/usr/bin/env bun
/**
 * Cross-compile the CLI to standalone binaries.
 *
 * Bun compiles all five targets from a single machine with no Docker, no cross
 * toolchain, and no CI matrix -- measured 61-95 MB each, running with no Bun on
 * PATH and a 20-30 ms cold start. This is why the project is Bun and not Rust:
 * Rust's distribution story here is worse, not better, once SQLite and a wasm
 * runtime have to link across five targets.
 */
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const ENTRY = 'packages/cli/src/bin.ts';
const OUT_DIR = 'dist';

export const TARGETS = [
  { target: 'bun-darwin-arm64', out: 'sgr-darwin-arm64' },
  { target: 'bun-darwin-x64', out: 'sgr-darwin-x64' },
  { target: 'bun-linux-x64', out: 'sgr-linux-x64' },
  { target: 'bun-linux-arm64', out: 'sgr-linux-arm64' },
  { target: 'bun-windows-x64', out: 'sgr-windows-x64.exe' },
] as const;

function hostTarget(): (typeof TARGETS)[number] {
  const key = `bun-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
  const found = TARGETS.find((t) => t.target === key);
  if (!found) throw new Error(`no build target for host ${key}`);
  return found;
}

async function build(target: string, out: string): Promise<number> {
  const outfile = join(OUT_DIR, out);
  const proc = Bun.spawn(
    ['bun', 'build', '--compile', `--target=${target}`, '--minify', '--sourcemap=none', '--outfile', outfile, ENTRY],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const code = await proc.exited;
  if (code !== 0) {
    process.stderr.write(await new Response(proc.stderr).text());
    throw new Error(`build failed for ${target}`);
  }
  return Bun.file(outfile).size;
}

if (import.meta.main) {
  const localOnly = process.argv.includes('--local');
  const targets = localOnly ? [hostTarget()] : TARGETS;

  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  const started = performance.now();
  for (const { target, out } of targets) {
    const t0 = performance.now();
    const size = await build(target, out);
    process.stdout.write(
      `${out.padEnd(22)} ${(size / 1e6).toFixed(0).padStart(3)} MB  ${((performance.now() - t0) / 1000).toFixed(1)}s\n`,
    );
  }
  process.stdout.write(`\n${targets.length} binaries in ${((performance.now() - started) / 1000).toFixed(1)}s\n`);
}
