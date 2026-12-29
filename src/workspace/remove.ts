import { constants } from "node:fs";
import { open, lstat, readdir, rm, unlink, chmod } from "node:fs/promises";
import path from "node:path";

import { TransientError } from "../core/types.js";

import { isInside } from "./paths.js";
import { removeSecureTreeUnder } from "./secureTree.js";

/** How hard to try when a file is briefly held by another process. */
export interface RemoveOptions {
  /** Retries on a busy or locked entry. Defaults to 8. */
  readonly retries?: number;
  /** Delay before the first retry; it grows linearly. Defaults to 100 ms. */
  readonly retryDelayMs?: number;
  /** Test seam called after a held directory has been listed. */
  readonly afterList?: (directory: string) => Promise<void>;
}

/**
 * Removes a directory tree that lives inside the work root.
 *
 * - It refuses any path that is not strictly inside `root`, so a bad name can
 *   never delete something else.
 * - It never deletes through a symbolic link or junction: a link is
 *   unlinked, its target is left alone.
 * - It retries while the platform reports an entry busy (a virus scanner, an
 *   indexer, a pack file still mapped), which is the usual reason a checkout
 *   cannot be deleted at the first attempt on Windows.
 * - When entries are read-only (pack files, some package caches) it clears
 *   the read-only bits inside the tree and tries again.
 *
 * Removing something that is already gone succeeds, so a repeated cleanup is
 * harmless.
 */
export async function removeTree(
  root: string,
  target: string,
  options: RemoveOptions = {},
): Promise<void> {
  if (!isInside(root, target)) {
    throw new Error("refusing to remove a path outside the work root");
  }
  if (process.platform === "linux") {
    const { afterList, retries = 8, retryDelayMs = 100 } = options;
    // A program that still writes there leaves a folder that is not empty, and then the next try helps.
    for (let attempt = 1; ; attempt += 1) {
      try {
        await removeSecureTreeUnder(root, target, afterList === undefined ? {} : { afterList });
        return;
      } catch (error) {
        if (attempt > retries) throw error;
        await new Promise((resolve) => setTimeout(resolve, attempt * retryDelayMs));
      }
    }
  }
  const attempt = (): Promise<void> =>
    rm(target, {
      recursive: true,
      force: true,
      maxRetries: options.retries ?? 8,
      retryDelay: options.retryDelayMs ?? 100,
    });
  try {
    await attempt();
  } catch {
    await makeWritable(target);
    await attempt();
  }
}

/** Removes one file or directory, trying again for a few seconds while the platform reports it busy. */
export function removeHeld(target: string): Promise<void> {
  // Without `recursive` Node.js ignores the retries.
  return rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}

/**
 * Does some work and removes its scratch files afterwards. The work's own
 * error comes first. When only the removal fails, that is a transient error.
 */
export async function withScratch<T>(
  scratch: readonly string[],
  work: () => Promise<T>,
  remove: (target: string) => Promise<void> = removeHeld,
): Promise<T> {
  let result: T;
  try {
    result = await work();
  } catch (error) {
    for (const target of scratch) await remove(target).catch(() => undefined);
    throw error;
  }
  try {
    for (const target of scratch) await remove(target);
  } catch (error) {
    throw new TransientError("scratch files could not be removed", { cause: error });
  }
  return result;
}

/**
 * Gives the owner write access to every directory and file in a tree so it
 * can be deleted. A link is never followed and never changed: only what is
 * really inside the tree is touched.
 */
async function makeWritable(target: string): Promise<void> {
  let info;
  try {
    info = await lstat(target);
  } catch {
    return;
  }
  if (info.isSymbolicLink()) return;
  if (process.platform !== "linux") {
    // Another user's agent runs on Linux only, so nobody can swap the entry here.
    await chmod(target, info.isDirectory() ? 0o700 : 0o600).catch(() => undefined);
    await makeEntriesWritable(target, info.isDirectory());
    return;
  }
  let handle;
  try {
    handle = await open(
      target,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        (info.isDirectory() ? constants.O_DIRECTORY : 0),
    );
    const current = await handle.stat();
    if (
      current.dev === info.dev &&
      current.ino === info.ino &&
      current.isDirectory() === info.isDirectory()
    )
      await handle.chmod(info.isDirectory() ? 0o700 : 0o600).catch(() => undefined);
  } catch {
    if (!info.isDirectory()) return;
    let pathHandle;
    try {
      pathHandle = await open(target, 0x200000 | constants.O_NOFOLLOW | constants.O_DIRECTORY);
      const current = await pathHandle.stat();
      if (current.dev === info.dev && current.ino === info.ino && current.isDirectory()) {
        // O_PATH pins this directory even when mode 000 prevents a normal open.
        await chmod(`/proc/self/fd/${String(pathHandle.fd)}`, 0o700);
      }
    } catch {
      return;
    } finally {
      await pathHandle?.close();
    }
  } finally {
    await handle?.close();
  }
  await makeEntriesWritable(target, info.isDirectory());
}

async function makeEntriesWritable(target: string, directory: boolean): Promise<void> {
  if (!directory) return;
  for (const name of await readdir(target).catch(() => [])) {
    await makeWritable(path.join(target, name));
  }
}

/** True when something (a file, a directory or a link) exists at `target`. */
export async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

const LOCK_NAMES = ["index.lock", "HEAD.lock", "config.lock", "packed-refs.lock", "shallow.lock"];

/**
 * Removes lock and temporary files a killed `git` left in a git directory:
 * the well-known `*.lock` files, `refs/**.lock` and unfinished packs.
 *
 * Two conditions keep it from deleting a lock that is in use. The caller
 * holds the directory's lock, and a file is removed only when it has not
 * been modified for `minAgeMs`: a git process that outlived its killed
 * parent may still own a fresh lock file, and that one is left alone.
 * These files live inside a registered resource, so the ledger covers them.
 */
export async function clearStaleGitLocks(
  gitDir: string,
  now: Date,
  minAgeMs = 10 * 60_000,
): Promise<number> {
  let removed = 0;
  const drop = async (file: string): Promise<void> => {
    try {
      const info = await lstat(file);
      if (!info.isFile() || now.getTime() - info.mtimeMs < minAgeMs) return;
      await unlink(file);
      removed += 1;
    } catch {
      // Not there, which is the normal case.
    }
  };
  for (const name of LOCK_NAMES) await drop(path.join(gitDir, name));
  const walk = async (dir: string, match: (name: string) => boolean): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, match);
      else if (entry.isFile() && match(entry.name)) await drop(full);
    }
  };
  await walk(path.join(gitDir, "refs"), (name) => name.endsWith(".lock"));
  await walk(path.join(gitDir, "objects", "pack"), (name) => name.startsWith("tmp_"));
  return removed;
}
