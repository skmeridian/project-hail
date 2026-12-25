import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import path from "node:path";

/**
 * A host write was refused because the target is not a plain file at the
 * place the host meant. The message says what was wrong and never carries
 * file content.
 */
export class HostWriteRefusedError extends Error {
  override readonly name = "HostWriteRefusedError";
  constructor(readonly reason: string) {
    super(`host write refused: ${reason}`);
  }
}

/** Options of {@link writeHostFile}. */
export interface HostWriteOptions {
  /**
   * The directory the host trusts. It must be a real directory (not a
   * link), and every directory from it down to the file must be one too.
   * Directories above it are the operator's and are not examined.
   */
  readonly root: string;
  /** `replace` truncates an existing file; `append` adds to it. */
  readonly mode: "replace" | "append";
}

const flag = (name: string): number =>
  (constants as unknown as Readonly<Record<string, number | undefined>>)[name] ?? 0;
/** Never through a link in the last component; never waiting on a pipe. Zero where the system lacks a flag. */
const BASE_FLAGS = constants.O_WRONLY | flag("O_NOFOLLOW") | flag("O_NONBLOCK");

const refuse = (reason: string): never => {
  throw new HostWriteRefusedError(reason);
};

function codeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function lstatOrNull(target: string): BigIntStats | null {
  try {
    return lstatSync(target, { bigint: true });
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    return refuse("the path cannot be examined");
  }
}

/** Walks from `root` to `parent`, creating what is missing, and refuses any link on the way. */
function ensureRealDirectories(root: string, parent: string): void {
  const relative = path.relative(root, parent);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    refuse("the file is not under its root directory");
  }
  mkdirSync(root, { recursive: true });
  if (lstatOrNull(root)?.isDirectory() !== true) refuse("the root directory is a link");
  let current = root;
  for (const segment of relative.split(path.sep)) {
    if (segment === "") continue;
    current = path.join(current, segment);
    let found = lstatOrNull(current);
    if (found === null) {
      try {
        mkdirSync(current);
      } catch (error) {
        if (codeOf(error) !== "EEXIST") throw error;
      }
      found = lstatOrNull(current);
    }
    // `lstat` does not follow: a symbolic link or a junction is not a directory here.
    if (found?.isDirectory() !== true)
      refuse("a directory on the way is a link or not a directory");
  }
}

const sameFile = (a: BigIntStats, b: BigIntStats): boolean => a.ino === b.ino && a.dev === b.dev;

/**
 * Writes text to a file on the host's behalf, next to directories an agent
 * may be able to write to.
 *
 * Invariants:
 * - Nothing is written unless `file` is a regular file with exactly one name
 *   (or does not exist yet), reached from `root` through real directories
 *   only. A symbolic link, a junction, a hard link to another file, a pipe
 *   or a device at the file, and a link anywhere between `root` and the
 *   file, are refused with a {@link HostWriteRefusedError}.
 * - The file is opened without following a link (`O_NOFOLLOW`, and
 *   create-exclusive for a new file). Where the system has no such flag the
 *   identity checks carry the guarantee: the file examined before the open,
 *   the open handle and the path afterwards must be the same file, and the
 *   directory must still resolve to itself.
 * - An existing file is truncated only after those checks passed, through
 *   the verified handle, so a refused write changes no file's content.
 *
 * A directory swapped for a link between the last check and a later write is
 * caught by that later write, not this one: Node has no `openat`.
 */
export function writeHostFile(file: string, text: string, options: HostWriteOptions): void {
  const parent = path.dirname(file);
  ensureRealDirectories(options.root, parent);
  const before = lstatOrNull(file);
  if (before !== null) {
    if (!before.isFile()) refuse("the target is not a regular file");
    if (before.nlink > 1n) refuse("the target has more than one name");
  }
  const append = options.mode === "append" ? constants.O_APPEND : 0;
  let handle: number;
  try {
    handle =
      before === null
        ? openSync(file, BASE_FLAGS | append | constants.O_CREAT | constants.O_EXCL, 0o600)
        : openSync(file, BASE_FLAGS | append);
  } catch (error) {
    return refuse(`the target could not be opened safely (${codeOf(error) ?? "error"})`);
  }
  try {
    const opened = fstatSync(handle, { bigint: true });
    if (!opened.isFile() || opened.nlink > 1n || (before !== null && !sameFile(before, opened))) {
      refuse("the target changed while it was being opened");
    }
    const after = lstatOrNull(file);
    if (after?.isFile() !== true || !sameFile(opened, after)) {
      refuse("the target was replaced while it was being opened");
    }
    const realParent = realpathSync(parent);
    if (realParent !== path.join(realpathSync(options.root), path.relative(options.root, parent))) {
      refuse("the target is reached through a link");
    }
    if (options.mode === "replace") ftruncateSync(handle, 0);
    const bytes = Buffer.from(text, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(handle, bytes, offset, bytes.length - offset, null);
    }
  } finally {
    closeSync(handle);
  }
}
