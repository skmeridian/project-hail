import { lstat, mkdir, readdir } from "node:fs/promises";
import path from "node:path";

import type { GitRunner } from "./git.js";
import { splitOutput } from "./git.js";
import { removeTree } from "./remove.js";
import { readDifferences } from "./stage.js";
import type { StageTarget } from "./stage.js";

/** A removed ignore file can bring more files to light, so it is looked at again this often. */
const MAX_PASSES = 5;

/**
 * Removes what lies at `name`, a path as git writes it. The first part of the
 * path that is no directory is removed in its place: behind a link, or a
 * junction on Windows, lies somebody else's file.
 */
async function removeAt(root: string, name: string): Promise<void> {
  const parts = name.split("/").filter((part) => part !== "");
  if (parts.length === 0 || parts.includes("..")) throw new Error("not a path of the tree");
  let at = root;
  for (const [index, part] of parts.entries()) {
    at = path.join(at, part);
    const info = await lstat(at).catch(() => null);
    if (info === null) return;
    if (index < parts.length - 1 && info.isDirectory()) continue;
    return removeTree(root, at);
  }
}

/** Whether an empty directory lies at `name`, reached through directories only and no link. */
async function isEmptyDirectory(root: string, name: string): Promise<boolean> {
  let at = root;
  for (const part of name.split("/")) {
    at = path.join(at, part);
    const info = await lstat(at).catch(() => null);
    if (info?.isDirectory() !== true) return false;
  }
  return (await readdir(at)).length === 0;
}

/** Makes every submodule entry the empty directory a checkout leaves for it. */
async function emptySubmodules(git: GitRunner, target: StageTarget): Promise<void> {
  const listed = await git.run(["ls-files", "--stage", "-z"], target);
  for (const line of splitOutput(listed.stdout, "nul")) {
    const name = /^160000 [0-9a-f]+ \d\t(.+)$/su.exec(line)?.[1];
    if (name === undefined) continue;
    if (await isEmptyDirectory(target.workTree, name)) continue;
    await removeAt(target.workTree, name);
    await mkdir(path.join(target.workTree, ...name.split("/")), { recursive: true });
  }
}

/**
 * Puts a working tree back to its index: changed and missing files are written
 * again, new files and repositories are removed. What the ignore rules of the
 * index's own files hide stays, such as installed dependencies.
 *
 * Invariants:
 * - Nothing is removed or written through a link: the link itself goes.
 * - No filter and no program runs, since the host's git has none.
 *
 * @param target with an index the host just made
 * @returns false when the tree still differs, for example because something
 *   is still writing to it
 */
export async function restoreTree(git: GitRunner, target: StageTarget): Promise<boolean> {
  await emptySubmodules(git, target);
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const { changed, others } = await readDifferences(git, target);
    const tracked = [...changed.present, ...changed.gone];
    if (tracked.length + others.length === 0) return true;
    // All of it goes before anything is written, so that attributes are read from the index.
    for (const name of [...others, ...tracked]) await removeAt(target.workTree, name);
    if (tracked.length > 0) {
      await git.run(["checkout-index", "--force", "-z", "--stdin"], {
        ...target,
        stdin: tracked.map((name) => `${name}\0`).join(""),
      });
    }
  }
  return false;
}
