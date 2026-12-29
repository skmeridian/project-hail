/**
 * A checkout an agent can write, and what the host does before it runs git
 * against that tree. The directory stays owned by hail so git's ownership
 * check passes for the host. The agent is let in by the group, not by a
 * second owner. Symlinks are never followed.
 */
import { constants } from "node:fs";
import { lstat, readdir, chmod, open } from "node:fs/promises";
import path from "node:path";

const DIR_MODE = 0o2770;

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
export async function shareAgentTree(root: string): Promise<void> {
  const info = await lstat(root).catch(() => null);
  if (info?.isDirectory() !== true) return;
  await walk(root, async (file, kind) => {
    if (kind === "link" || kind === "drop") return;
    if (kind === "dir") {
      const current = await lstat(file).catch(() => null);
      if (current === null || current.uid !== process.getuid?.()) return;
      await chmodNoFollow(file, DIR_MODE);
      return;
    }
    const current = await lstat(file).catch(() => null);
    if (current === null || current.uid !== process.getuid?.() || current.nlink !== 1) return;
    const executable = (current.mode & 0o0100) !== 0 ? 0o0010 : 0;
    const desired = (current.mode & 0o7000) | 0o660 | (current.mode & 0o0100) | executable;
    if ((current.mode & 0o7777) !== desired) await chmodNoFollow(file, desired);
  });
}

async function chmodNoFollow(file: string, mode: number): Promise<void> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
        `cannot share ${file}; systemd RestrictSUIDSGID may be blocking the setgid directory bit`,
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

/** Owner keeps its bits. Group and other lose read and write; other may execute. */
async function traverseOnly(dir: string): Promise<void> {
  const info = await lstat(dir).catch(() => null);
  if (info?.isDirectory() !== true) return;
  await chmod(dir, keptMode(info.mode, 0o001)).catch(() => undefined);
}

/** Makes siblings of the one path component private before opening the next component. */
async function lockSiblings(dir: string, keep: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name === keep || entry.isSymbolicLink()) continue;
    const mode = entry.isDirectory() ? 0o700 : 0o600;
    await chmod(path.join(dir, entry.name), mode).catch(() => undefined);
  }
}

/**
 * Lets the agent read the host's git objects and nothing else beside them.
 * Each directory from `hostRoot` to the git dir can be walked through but
 * not listed, and every sibling on that path becomes owner-only. Object
 * files stay world-readable and not writable. The group is cleared so a
 * shared group cannot write the host root. Symlinks are not followed.
 */
export async function shareHostObjects(hostRoot: string, gitDir: string): Promise<void> {
  const objects = path.join(gitDir, "objects");
  const rel = path.relative(hostRoot, objects);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return;
  let cursor = hostRoot;
  for (const part of rel.split(path.sep)) {
    await lockSiblings(cursor, part);
    await traverseOnly(cursor);
    cursor = path.join(cursor, part);
  }
  const root = await lstat(objects).catch(() => null);
  if (root?.isDirectory() !== true) return;
  await walk(objects, async (file, kind) => {
    if (kind === "link" || kind === "drop") return;
    const info = await lstat(file).catch(() => null);
    if (info === null) return;
    const low = kind === "dir" ? 0o005 : 0o004;
    await chmod(file, keptMode(info.mode, low)).catch(() => undefined);
  });
}
