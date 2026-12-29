import path from "node:path";

import type { GitRunner, GitRunOptions } from "./git.js";
import { readRegular } from "./plainFile.js";

/**
 * How a repository names its objects. It is fixed when the repository is made,
 * and git neither fetches between two formats nor converts one into the other.
 */
export type ObjectFormat = "sha1" | "sha256";

/** The format of the repository a full commit id comes from: 64 digits are SHA-256. Pure. */
export function objectFormatOf(sha: string): ObjectFormat {
  return sha.length === 64 ? "sha256" : "sha1";
}

/** The configuration that names a format. Git reads extensions only from format version 1 on. Pure. */
export function formatConfig(format: ObjectFormat): { version: 0 | 1; lines: readonly string[] } {
  if (format === "sha1") return { version: 0, lines: [] };
  return { version: 1, lines: ["[extensions]", "\tobjectformat = sha256"] };
}

/**
 * The format a git directory says it has. For a directory that git or Hail
 * wrote; a file that cannot be read or names no format counts as SHA-1, which
 * is what git takes it for.
 */
export async function readObjectFormat(gitDir: string): Promise<ObjectFormat> {
  const config = (await readRegular(path.join(gitDir, "config"), 1024 * 1024)) ?? "";
  return /^\s*objectformat\s*=\s*"?sha256"?\s*$/imu.test(config) ? "sha256" : "sha1";
}

/**
 * Makes an empty bare repository of the given format. The format is always
 * stated, because which one git takes by itself depends on its version.
 */
export async function initBare(
  git: GitRunner,
  directory: string,
  format: ObjectFormat,
  options: GitRunOptions,
): Promise<void> {
  const init = ["init", "--bare", "--quiet", `--object-format=${format}`, "--", directory];
  await git.run(init, options);
}
