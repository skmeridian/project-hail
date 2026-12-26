/** Looks at the submodules of a working tree as data. Git is never run in one. */
import path from "node:path";

import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { isInside } from "./paths.js";
import { readPlain } from "./plainFile.js";
import { isFullSha } from "./refs.js";

const MAX_FILE = 1024 * 1024;

/**
 * How many submodules are checked out at another commit than the index names.
 * One whose commit cannot be read counts as well; one that is not checked out
 * does not. The host stages neither, so a caller can say what stayed behind.
 */
export async function countMovedSubmodules(
  git: GitRunner,
  index: GitRunOptions,
  workTree: string,
): Promise<number> {
  const listed = await git.run(["ls-files", "--stage", "-z"], index);
  let count = 0;
  for (const entry of splitOutput(listed.stdout, "nul")) {
    // `<mode> <object> <stage>\t<path>`
    const found = /^160000 ([0-9a-f]+) \d\t([^]+)$/u.exec(entry);
    if (found === null) continue;
    const [, recorded = "", name = ""] = found;
    const at = await checkedOut(workTree, name);
    if (at !== "nothing" && at !== recorded) count += 1;
  }
  return count;
}

/** The commit a submodule is at. `nothing`: no repository lies there. Null: it cannot be told. */
async function checkedOut(workTree: string, name: string): Promise<string | null> {
  const parts = name.split("/");
  const read = (...file: readonly string[]): Promise<string | null> =>
    readPlain(MAX_FILE, workTree, ...file);
  const own = await read(...parts, ".git", "HEAD");
  if (own !== null) return headOf(own, (ref) => read(...parts, ".git", ...ref));
  // Usually `.git` is a file that names a directory below the outer repository's.
  const pointer = await read(...parts, ".git");
  if (pointer === null) return "nothing";
  const named = /^gitdir: ([^\r\n]+)/u.exec(pointer)?.[1];
  if (named === undefined) return null;
  const dir = path.resolve(workTree, ...parts, named);
  if (!isInside(workTree, dir)) return null;
  const inside = path.relative(workTree, dir).split(path.sep);
  const head = await read(...inside, "HEAD");
  return head === null ? null : headOf(head, (ref) => read(...inside, ...ref));
}

/** Follows a `HEAD` file to a commit id, over at most one branch file. */
async function headOf(
  text: string,
  read: (ref: readonly string[]) => Promise<string | null>,
): Promise<string | null> {
  const head = text.trim();
  if (isFullSha(head)) return head;
  const ref = /^ref: (refs\/heads\/\S+)$/u.exec(head)?.[1]?.split("/");
  if (ref === undefined || ref.some((part) => part === "" || part === "." || part === "..")) {
    return null;
  }
  const tip = (await read(ref))?.trim() ?? "";
  return isFullSha(tip) ? tip : null;
}
