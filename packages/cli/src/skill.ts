import { buildCommands, generateSkill } from '@saguri/tools';
import { buildRegistry } from '@saguri/registry/packs';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * The skill is the whole agent integration, so the binary carries it.
 *
 * A downloaded `sgr` has no repository to copy from -- the text import embeds
 * the file at compile time, which is what makes `sgr skill install` work from
 * a bare binary on a machine that has never seen this source tree.
 */
const SKILL_TEXT = generateSkill(buildCommands(buildRegistry()));

export const SKILL: string = SKILL_TEXT;

/**
 * Where a harness looks for a skill. Directories only -- no config file is
 * read, parsed or merged, which is the property that makes this maintainable
 * where a stanza per harness was not.
 */
const TARGETS = ['.claude/skills', '.agents'] as const;

export interface InstallOptions {
  /** Write under $HOME rather than the repository. */
  user?: boolean;
  /** One explicit directory, instead of the known targets. */
  dir?: string;
  /** The repository to install into. Defaults to the working directory. */
  cwd?: string;
}

/**
 * Write the skill and return every path written, in order.
 *
 * Overwrites unconditionally: the file is generated and pinned to this binary,
 * and a stale copy naming a command the binary no longer has is exactly the
 * failure this command exists to repair.
 */
export function installSkill(options: InstallOptions = {}): string[] {
  const base = options.user ? homedir() : resolve(options.cwd ?? process.cwd());
  const bases = options.dir ? [resolve(options.dir)] : TARGETS.map((t) => join(base, t));

  return bases.map((dir) => {
    const target = join(dir, 'saguri');
    mkdirSync(target, { recursive: true });
    const file = join(target, 'SKILL.md');
    writeFileSync(file, SKILL);
    return file;
  });
}
