import { readFile } from "node:fs/promises";
import path from "node:path";

import type { ClassifiedError } from "../core/types.js";
import type { GitRunner, GitRunOptions } from "./git.js";
import { GitError } from "./git.js";
import { MIN_SHA256_GIT, tooOldForSha256 } from "./gitVersion.js";

/**
 * How a repository names its objects. It is fixed when the repository is made,
 * and git neither fetches between two formats nor converts one into the other.
 */
export type ObjectFormat = "sha1" | "sha256";

/** The installed git cannot work on a SHA-256 repository. Not retried: somebody must install another one. */
export class GitTooOldError extends Error implements ClassifiedError {
  readonly retryClass = "fatal" as const;
  constructor(version: string) {
    super(
      `this repository uses SHA-256 commit ids, which git ${version} cannot handle: ` +
        `install git ${MIN_SHA256_GIT} or later on this worker`,
    );
    this.name = "GitTooOldError";
  }
}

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
  const config = await readFile(path.join(gitDir, "config"), "utf8").catch(() => "");
  return /^\s*objectformat\s*=\s*"?sha256"?\s*$/imu.test(config) ? "sha256" : "sha1";
}

/**
 * Makes an empty bare repository of the given format. The format is always
 * stated, because which one git takes by itself depends on its version.
 *
 * @throws {GitTooOldError} when the installed git cannot make a SHA-256 one.
 */
export async function initBare(
  git: GitRunner,
  directory: string,
  format: ObjectFormat,
  options: GitRunOptions,
): Promise<void> {
  // A git too old for the option would refuse it for SHA-1 as well; the variable it ignores.
  const option = format === "sha256" ? ["--object-format=sha256"] : [];
  try {
    await git.run(["init", "--bare", "--quiet", ...option, "--", directory], {
      ...options,
      env: { ...options.env, GIT_DEFAULT_HASH: format },
    });
  } catch (error) {
    if (format === "sha1" || !(error instanceof GitError)) throw error;
    const version = tooOldForSha256(await git.text(["--version"], options));
    throw version === null ? error : new GitTooOldError(version);
  }
}
