import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import {
  findOnPosixPath,
  findOnWindowsPath,
  isFullDirectory,
} from "../../runners/process/command.js";
import type { CommandFs } from "../../runners/process/command.js";
import { isInsideDir } from "../../runners/process/strays.js";

/** The file-system reads the lookup of a program needs. */
export interface ProgramFs extends Pick<CommandFs, "isFile"> {
  /** The path with every link followed, or null when it does not exist. */
  realPath(file: string): string | null;
}

/** Where a program is looked for. */
export interface ProgramSearch {
  /** The host's environment: its `PATH`, and `PATHEXT` on Windows. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  /** Directories that hold files of pull requests. Nothing under them is ever a program. */
  readonly untrusted: readonly string[];
}

/** {@link ProgramFs} on the real file system. */
export const nodeProgramFs: ProgramFs = {
  isFile: (file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  },
  realPath: (file) => {
    try {
      return realpathSync.native(file);
    } catch {
      return null;
    }
  },
};

/** Whether a configured program is found the same way whatever tree is scanned: by name, or by full path. */
export function isHostProgram(command: string): boolean {
  return path.isAbsolute(command) || !/[\\/]/u.test(command);
}

/**
 * The full path of an audit program, or null when it must not be started.
 *
 * Invariants:
 * - The working directory is never searched, and neither is a `PATH` entry
 *   that is relative.
 * - Nothing under an untrusted directory is a program, links followed.
 * - One absolute `PATH` entry under an untrusted directory rules out every
 *   program: what is started looks its own helpers up on the same `PATH`.
 */
export function findAuditProgram(
  command: string,
  search: ProgramSearch,
  fs: ProgramFs = nodeProgramFs,
): string | null {
  const { platform } = search;
  const windows = platform === "win32";
  const real = (file: string): string => fs.realPath(file) ?? file;
  const untrusted = [...search.untrusted, ...search.untrusted.map(real)];
  const isUntrusted = (file: string): boolean =>
    [file, real(file)].some((at) => untrusted.some((dir) => isInsideDir(dir, at, platform)));

  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(search.env)) {
    if (value !== undefined) env[name] = value;
  }
  const searched = Object.entries(env)
    .filter(([name]) => (windows ? name.toLowerCase() === "path" : name === "PATH"))
    .flatMap(([, value]) => value.split(windows ? ";" : ":"))
    .map((entry) => (windows ? entry.trim().replace(/^"(.*)"$/u, "$1") : entry))
    .filter((entry) => isFullDirectory(entry, windows));
  if (searched.some(isUntrusted)) return null;

  const full = isFullDirectory(command, windows);
  // Any other path is relative, on Windows also `\dir\tool`, which depends on the current drive.
  if (command === "" || (!full && /[\\/]/u.test(command))) return null;
  const files: CommandFs = { isFile: (file) => fs.isFile(file), readText: () => null };
  let found: string | null = command;
  if (windows) found = findOnWindowsPath(command, "", env, files);
  else if (!full) found = findOnPosixPath(command, env, files);
  return found !== null && fs.isFile(found) && !isUntrusted(found) ? found : null;
}
