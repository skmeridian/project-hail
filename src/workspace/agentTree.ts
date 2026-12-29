/**
 * A checkout an agent can write, and what the host does before it runs git
 * against that tree. The directory stays owned by hail so git's ownership
 * check passes for the host. The agent is let in by the group, not by a
 * second owner. Symlinks are never followed.
 */
import { constants } from "node:fs";
import type { BigIntStats, PathLike, Stats } from "node:fs";
import { lstat, readdir, chmod, open } from "node:fs/promises";
import path from "node:path";
import { walkSecureTree } from "./secureTree.js";
import type { SecureTreeOptions } from "./secureTree.js";

const DIR_MODE = 0o2770;

/** The opened handle must still be the owned, single-link object seen by lstat. */
export function isSameOwnedObject(
  before: Stats,
  current: Stats | BigIntStats,
  uid: number,
  directory: boolean,
): boolean {
  return (
    Number(current.uid) === uid &&
    Number(current.dev) === before.dev &&
    Number(current.ino) === before.ino &&
    Number(current.nlink) === before.nlink &&
    (directory ? current.isDirectory() : current.isFile() && current.nlink === 1)
  );
}

type Kind = "dir" | "file" | "link" | "drop";

async function walk(dir: string, each: (file: string, kind: Kind) => Promise<void>): Promise<void> {
  await each(dir, "dir");
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      await each(full, "link");
      continue;
    }
    if (entry.isDirectory()) {
      await walk(full, each);
      continue;
    }
    if (entry.isFile()) await each(full, "file");
    else if (entry.isFIFO() || entry.isSocket()) await each(full, "drop");
  }
}

/**
 * Makes a checkout group-writable (setgid, mode 02770 on directories and
 * 0660 on files, mirroring the owner's executable bit to the group) so hail
 * and the agent user can both write and run it. Skips symbolic links and
 * multiply-linked files: chmod would also change a name outside the checkout.
 * The agent does not need those package-store links writable or executable;
 * their contents remain readable without changing their shared mode.
 */
export async function shareAgentTree(root: string, options: SecureTreeOptions = {}): Promise<void> {
  if (process.platform === "linux") {
    await walkSecureTree(
      root,
      async ({ path: file, directory, link }) => {
        if (link) return;
        const current = await lstat(file, { bigint: false }).catch(() => null);
        if (current === null || current.uid !== process.getuid?.()) return;
        if (directory) {
          await chmodNoFollow(file, DIR_MODE, current, false);
        } else if (current.isFile() && current.nlink === 1) {
          const executable = (current.mode & 0o0100) !== 0 ? 0o0010 : 0;
          const desired = (current.mode & 0o7000) | 0o660 | (current.mode & 0o0100) | executable;
          if ((current.mode & 0o7777) !== desired)
            await chmodNoFollow(file, desired, current, true);
        }
      },
      options,
    );
    return;
  }
  const info = await lstat(root, { bigint: false }).catch(() => null);
  if (info?.isDirectory() !== true) return;
  await walk(root, async (file, kind) => {
    if (kind === "link" || kind === "drop") return;
    if (kind === "dir") {
      const current = await lstat(file, { bigint: false }).catch(() => null);
      if (current === null || current.uid !== process.getuid?.()) return;
      await chmodNoFollow(file, DIR_MODE, current, false);
      return;
    }
    const current = await lstat(file, { bigint: false }).catch(() => null);
    if (current === null || current.uid !== process.getuid?.() || current.nlink !== 1) return;
    const executable = (current.mode & 0o0100) !== 0 ? 0o0010 : 0;
    const desired = (current.mode & 0o7000) | 0o660 | (current.mode & 0o0100) | executable;
    if ((current.mode & 0o7777) !== desired) await chmodNoFollow(file, desired, current, true);
  });
}

async function chmodNoFollow(
  file: PathLike,
  mode: number,
  before: Stats,
  singleLink: boolean,
): Promise<void> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const current = await handle.stat({ bigint: false });
    const uid = process.getuid?.();
    if (uid === undefined || !isSameOwnedObject(before, current, uid, !singleLink)) return;
    await handle.chmod(mode);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      ["ENOENT", "ENOTDIR", "ELOOP", "ENXIO"].includes(String(error.code))
    ) {
      return;
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "EPERM") {
      throw new Error(
        `cannot share ${file.toString()}; systemd RestrictSUIDSGID may be blocking the setgid directory bit`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    await handle?.close();
  }
}

function keptMode(mode: number, low: number): number {
  return (mode & 0o7700) | low;
}

/**
 * What a host directory on the way to the objects allows others: walk through
 * it, nothing else. The group gets the same, because the kernel looks only at
 * the group's bits for an agent user that is in the directory's group.
 */
const TRAVERSE = 0o011;

/** The folders of the host root that hold the host half of checkouts. */
const CHECKOUT_PARENTS: ReadonlySet<string> = new Set(["jobs", "threads"]);

/** Owner keeps its bits. Group and other lose read and write and may walk through. */
async function traverseOnly(dir: string): Promise<void> {
  const info = await lstat(dir).catch(() => null);
  if (info?.isDirectory() !== true) return;
  await chmod(dir, keptMode(info.mode, TRAVERSE)).catch(() => undefined);
}

/** Makes siblings of the one path component private before opening the next component. */
async function lockSiblings(
  dir: string,
  keep: string,
  mayBeOpen: (name: string) => boolean,
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === keep || entry.isSymbolicLink()) continue;
    const sibling = path.join(dir, entry.name);
    const info = await lstat(sibling).catch(() => null);
    const open = info === null ? null : info.mode & 0o077;
    // Private already. Writing it again could undo another job that opens it right now.
    if (open === 0) continue;
    // Opened to be walked through, and no further: another live run may be using it.
    if (info?.isDirectory() === true && open === TRAVERSE && mayBeOpen(entry.name)) continue;
    const mode = entry.isDirectory() ? 0o700 : 0o600;
    await chmod(sibling, mode).catch(() => undefined);
  }
}

/**
 * Lets the agent read the host's git objects and nothing else beside them.
 * Each directory from `hostRoot` to the git dir can be walked through but
 * not listed, and every sibling on that path becomes owner-only. Object
 * files stay readable and not writable, for a shared group too. Symlinks are not followed.
 */
export async function shareHostObjects(hostRoot: string, gitDir: string): Promise<void> {
  const objects = path.join(gitDir, "objects");
  const rel = path.relative(hostRoot, objects);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return;
  let cursor = hostRoot;
  const parts = rel.split(path.sep);
  for (const [depth, part] of parts.entries()) {
    // `jobs` and `threads` side by side, and the folder of each job or thread in them.
    await lockSiblings(cursor, part, (name) =>
      depth === 0
        ? CHECKOUT_PARENTS.has(name)
        : depth === 1 && CHECKOUT_PARENTS.has(parts[0] ?? ""),
    );
    await traverseOnly(cursor);
    cursor = path.join(cursor, part);
  }
  const root = await lstat(objects).catch(() => null);
  if (root?.isDirectory() !== true) return;
  await walk(objects, async (file, kind) => {
    if (kind === "link" || kind === "drop") return;
    const info = await lstat(file).catch(() => null);
    if (info === null) return;
    const low = kind === "dir" ? 0o055 : 0o044;
    await chmod(file, keptMode(info.mode, low)).catch(() => undefined);
  });
}
