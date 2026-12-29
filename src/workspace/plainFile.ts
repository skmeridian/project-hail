/** Reads files below a directory that an agent can write, without following a link anywhere on the way. */
import type { BigIntStats } from "node:fs";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";

// Windows has neither flag; the comparison after opening stands there alone.
const READ_PLAIN =
  constants.O_RDONLY |
  ((constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0) |
  ((constants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0);

const look = (file: string): Promise<BigIntStats | null> =>
  lstat(file, { bigint: true }).catch(() => null);

/** Whether every directory from below `root` down to `parts` is one, and no link or junction. */
async function areDirectories(root: string, parts: readonly string[]): Promise<boolean> {
  let dir = root;
  for (const part of parts) {
    dir = path.join(dir, part);
    if ((await look(dir))?.isDirectory() !== true) return false;
  }
  return true;
}

/**
 * Opens a regular file below `root`, or gives null when it is missing, is
 * something else, or is reached through a link. `root` itself is the host's
 * and is not checked. The caller closes the handle.
 */
export async function openPlain(
  root: string,
  ...parts: readonly string[]
): Promise<{ readonly handle: FileHandle; readonly size: number } | null> {
  if (!(await areDirectories(root, parts.slice(0, -1)))) return null;
  const file = path.join(root, ...parts);
  const seen = await look(file);
  // A second name can be a file the agent must not make the host open, such as a key.
  if (seen?.isFile() !== true || seen.nlink > 1n) return null;
  const handle = await open(file, READ_PLAIN).catch(() => null);
  if (handle === null) return null;
  try {
    // What was opened must be what was looked at, and must still be reached the same way.
    const opened = await handle.stat({ bigint: true });
    const same =
      opened.isFile() && opened.nlink <= 1n && opened.dev === seen.dev && opened.ino === seen.ino;
    if (same && (await areDirectories(root, parts.slice(0, -1)))) {
      return { handle, size: Number(opened.size) };
    }
  } catch {
    // Closed below.
  }
  await handle.close();
  return null;
}

/**
 * The text of one regular file that is not a link and has no second name.
 * `file` is a path the host chose. Null when it is missing or not that kind of file.
 */
export async function readRegular(file: string, maxBytes: number): Promise<string | null> {
  const seen = await look(file);
  if (seen?.isFile() !== true || seen.nlink > 1n) return null;
  const handle = await open(file, READ_PLAIN).catch(() => null);
  if (handle === null) return null;
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.nlink > 1n ||
      opened.dev !== seen.dev ||
      opened.ino !== seen.ino
    ) {
      return null;
    }
    return opened.size > BigInt(maxBytes) ? null : await handle.readFile("utf8");
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** The text of a regular file of at most `maxBytes` below `root`; null as in {@link openPlain}. */
export async function readPlain(
  maxBytes: number,
  root: string,
  ...parts: readonly string[]
): Promise<string | null> {
  const found = await openPlain(root, ...parts);
  if (found === null) return null;
  try {
    return found.size > maxBytes ? null : await found.handle.readFile("utf8");
  } catch {
    return null;
  } finally {
    await found.handle.close();
  }
}

/** The names in a directory below `root`; null when it is missing or reached through a link. */
export async function listPlain(
  root: string,
  ...parts: readonly string[]
): Promise<string[] | null> {
  if (!(await areDirectories(root, parts))) return null;
  return readdir(path.join(root, ...parts)).catch(() => null);
}
