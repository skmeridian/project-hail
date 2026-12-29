import { constants } from "node:fs";
import type { PathLike } from "node:fs";
import { chmod, lstat, open, readdir, rmdir, unlink } from "node:fs/promises";
import path from "node:path";

/** Test seam called after a directory listing and before its entries are used. */
export interface SecureTreeOptions {
  readonly afterList?: (directory: string) => Promise<void>;
}

const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const pathFlags = 0x200000 | constants.O_DIRECTORY | constants.O_NOFOLLOW;

const fdPath = (fd: number): string => `/proc/self/fd/${String(fd)}`;

/**
 * An entry of a held directory. A name is bytes: one that is not valid UTF-8,
 * as an old repository or an agent may bring, would be lost as text.
 */
export function entryPath(fd: number, name: string | Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${fdPath(fd)}/`), Buffer.from(name)]);
}

function codeOf(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

async function openDirectoryAt(
  parentFd: number,
  name: string | Buffer,
): Promise<Awaited<ReturnType<typeof open>> | null> {
  const target = entryPath(parentFd, name);
  try {
    return await open(target, dirFlags);
  } catch (error) {
    if (codeOf(error) !== "EACCES") {
      return null;
    }
    const pinned = await open(target, pathFlags).catch(() => null);
    if (pinned === null) return null;
    const current = await pinned.stat();
    if (!current.isDirectory()) {
      await pinned.close();
      return null;
    }
    const opened = await chmod(fdPath(pinned.fd), current.mode | 0o700).then(
      () => true,
      async () => {
        await pinned.close();
        return false;
      },
    );
    return opened ? pinned : null;
  }
}

/** Walks a Linux tree through held directory descriptors; callbacks get anchored entry paths. */
export async function walkSecureTree(
  root: string,
  visit: (entry: {
    readonly path: PathLike;
    readonly directory: boolean;
    readonly link: boolean;
  }) => Promise<void>,
  options: SecureTreeOptions = {},
): Promise<void> {
  if (process.platform !== "linux") throw new Error("secure tree walk requires Linux");
  const parent = await open(path.dirname(root), dirFlags);
  try {
    const name = path.basename(root);
    const rootInfo = await lstat(entryPath(parent.fd, name)).catch(() => null);
    if (rootInfo?.isDirectory() !== true) return;
    const rootHandle = await openDirectoryAt(parent.fd, name);
    if (rootHandle === null) return;
    try {
      await walkHandle(rootHandle, root, visit, options);
    } finally {
      await rootHandle.close();
    }
  } finally {
    await parent.close();
  }
}

async function walkHandle(
  directory: Awaited<ReturnType<typeof open>>,
  label: string,
  visit: (entry: {
    readonly path: PathLike;
    readonly directory: boolean;
    readonly link: boolean;
  }) => Promise<void>,
  options: SecureTreeOptions,
): Promise<void> {
  await visit({ path: `${fdPath(directory.fd)}/.`, directory: true, link: false });
  const listing = fdPath(directory.fd);
  const names = await readdir(listing, { encoding: "buffer" });
  await options.afterList?.(label);
  for (const name of names) {
    const anchored = entryPath(directory.fd, name);
    const info = await lstat(anchored).catch(() => null);
    if (info === null) continue;
    if (info.isSymbolicLink()) {
      await visit({ path: anchored, directory: false, link: true });
    } else if (info.isDirectory()) {
      const child = await openDirectoryAt(directory.fd, name);
      if (child === null) continue;
      try {
        await walkHandle(child, path.join(label, name.toString()), visit, options);
      } finally {
        await child.close();
      }
    } else {
      await visit({ path: anchored, directory: false, link: false });
    }
  }
}

/** Removes target after descending from the trusted work root through held directory handles. */
export async function removeSecureTreeUnder(
  root: string,
  target: string,
  options: SecureTreeOptions = {},
): Promise<void> {
  if (process.platform !== "linux") throw new Error("secure tree removal requires Linux");
  const relative = path.relative(root, target);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return;
  // The work root is the host's own, also where it is reached through a link.
  let current = await open(root, constants.O_RDONLY | constants.O_DIRECTORY).catch(
    (error: unknown) => {
      if (codeOf(error) === "ENOENT") return null;
      throw error;
    },
  );
  if (current === null) return;
  try {
    const parts = relative.split(path.sep);
    for (const part of parts.slice(0, -1)) {
      const next = await openDirectoryAt(current.fd, part);
      if (next === null) {
        if (await isGone(entryPath(current.fd, part))) return;
        throw new Error("a folder on the way to the removed one could not be opened");
      }
      await current.close();
      current = next;
    }
    const leaf = parts.at(-1);
    if (leaf !== undefined) await removeEntry(current.fd, leaf, target, options);
  } finally {
    await current.close();
  }
}

const isGone = (file: PathLike): Promise<boolean> =>
  lstat(file).then(
    () => false,
    (error: unknown) => codeOf(error) === "ENOENT",
  );

async function removeEntry(
  parentFd: number,
  name: string | Buffer,
  label: string,
  options: SecureTreeOptions,
): Promise<void> {
  const target = entryPath(parentFd, name);
  const info = await lstat(target).catch(() => null);
  if (info === null) return;
  if (info.isDirectory() && !info.isSymbolicLink()) {
    const directory = await openDirectoryAt(parentFd, name);
    if (directory === null) {
      if (await isGone(target)) return;
      throw new Error("a folder could not be opened, so it was not removed");
    }
    try {
      await directory.chmod(0o700).catch(() => undefined);
      const names = await readdir(fdPath(directory.fd), { encoding: "buffer" });
      await options.afterList?.(label);
      for (const child of names)
        await removeEntry(directory.fd, child, path.join(label, child.toString()), options);
    } finally {
      await directory.close();
    }
    await rmdir(target).catch((error: unknown) => {
      if (codeOf(error) !== "ENOENT") throw error;
    });
  } else {
    await unlink(target).catch((error: unknown) => {
      if (codeOf(error) !== "ENOENT") throw error;
    });
  }
}
