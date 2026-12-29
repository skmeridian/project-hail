import { chmod, lstat, mkdir } from "node:fs/promises";

import type { WorkRootLayout } from "./paths.js";

/** The worker writes, the work group walks through and lists, nobody else sees it. */
const WORKER_ONLY = 0o750;

/**
 * Makes sure that the folders above the checkouts are the worker's own, before
 * the worker uses a path below them.
 *
 * Invariant: the agent user can never replace a folder on the way to a
 * checkout. `O_NOFOLLOW` and git look only at the last part of a path, so a
 * swapped parent would send a checkout, with its delete and overwrite, to
 * whatever place the agent chose. The start check proves that the agent
 * cannot write the work root; this proves the level below it, each time,
 * whatever the worker's umask is.
 *
 * @throws when one of them is a link, no directory, or not the worker's.
 */
export async function secureWorkFolders(
  layout: Pick<WorkRootLayout, "jobs" | "threads">,
): Promise<void> {
  for (const dir of [layout.jobs, layout.threads]) {
    await mkdir(dir, { mode: WORKER_ONLY }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    const info = await lstat(dir);
    if (!info.isDirectory() || info.uid !== process.getuid?.()) {
      throw new Error(
        `${dir} is not a folder of the worker. Look at what put it there, remove it and restart Hail`,
      );
    }
    // The setgid bit stays: what is made below keeps the work group.
    if ((info.mode & 0o022) !== 0) await chmod(dir, info.mode & 0o7755);
  }
}
