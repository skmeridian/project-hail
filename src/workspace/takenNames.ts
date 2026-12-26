/** New files of a pull request whose name or number the base branch has given away by now. Host git only. */
import { assertSealed } from "./agentRepo.js";
import { pathGroups } from "./changeFacts.js";
import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { assertFullSha } from "./refs.js";
import type { Workspace } from "./types.js";

/** One new file and the base's file that is in its way. Both paths are text of the repository: untrusted. */
export interface TakenName {
  readonly path: string;
  /** Equal to `path` when that very file is there now. */
  readonly takenBy: string;
}

const folderOf = (file: string): string => file.slice(0, file.lastIndexOf("/") + 1);

/**
 * The digits a file name starts with, two at least, or null. A date is not a
 * number: many files may share one. Pure.
 */
export function leadingNumber(file: string): string | null {
  const name = file.slice(folderOf(file).length);
  if (/^(?:19|20)\d\d[-_.]\d\d(?!\d)/u.test(name)) return null;
  return /^\d{2,}/u.exec(name)?.[0] ?? null;
}

/**
 * The new files of which the base has the path, or in the same folder the
 * number under another name. Pure.
 *
 * Invariants:
 * - A file the pull request deletes is in nobody's way.
 * - A folder in which files share numbers as a rule gives no numbers: more
 *   than a quarter of those on the base are used twice (a migration and its
 *   way back, for example).
 */
export function takenNames(
  added: readonly string[],
  deleted: readonly string[],
  onBase: readonly string[],
): TakenName[] {
  const gone = new Set(deleted);
  const there = new Set(onBase);
  /** By folder, then by number. */
  const folders = new Map<string, Map<string, string[]>>();
  for (const file of onBase) {
    const number = leadingNumber(file);
    if (number === null) continue;
    const numbers = folders.get(folderOf(file)) ?? new Map<string, string[]>();
    folders.set(folderOf(file), numbers.set(number, [...(numbers.get(number) ?? []), file]));
  }
  return added.flatMap((file): TakenName[] => {
    if (there.has(file)) return [{ path: file, takenBy: file }];
    const number = leadingNumber(file);
    const numbers = folders.get(folderOf(file));
    if (number === null || numbers === undefined) return [];
    const shared = [...numbers.values()].filter((files) => files.length > 1).length;
    if (shared * 4 > numbers.size) return [];
    const takenBy = numbers.get(number)?.find((other) => !gone.has(other));
    return takenBy === undefined ? [] : [{ path: file, takenBy }];
  });
}

const HOW = ["--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-relative"];

/**
 * Compares the files the workspace's head adds with the tip of the base. No
 * file has to be changed on both sides for a clash, so a merge does not show it.
 *
 * Invariant: a git failure throws. "Nothing is taken" is never a guess.
 */
export async function readTakenNames(
  git: GitRunner,
  workspace: Workspace,
  baseTip: string,
  signal?: AbortSignal,
): Promise<TakenName[]> {
  assertFullSha(baseTip, "the base tip");
  await assertSealed(workspace.gitDir, workspace.gitDirSeal);
  const at: GitRunOptions = {
    ...{ cwd: workspace.hostDir, gitDir: workspace.gitDir },
    env: { GIT_LITERAL_PATHSPECS: "1" },
    ...(signal === undefined ? {} : { signal }),
  };
  const { headSha } = workspace;
  // Exit code 1: the two have no commit in common, so nothing is new since then.
  const shared = await git.run(["merge-base", baseTip, headSha], { ...at, okExitCodes: [0, 1] });
  const mergeBase = shared.stdout.trim();
  if (mergeBase === "") return [];
  const changed = async (filter: string): Promise<string[]> => {
    const range = [`--diff-filter=${filter}`, mergeBase, headSha, "--"];
    return splitOutput((await git.run(["diff", ...HOW, ...range], at)).stdout, "nul");
  };
  const added = await changed("A");
  if (added.length === 0) return [];
  const folders = [...new Set(added.map(folderOf))];
  const groups = pathGroups(folders.filter((folder) => folder !== ""));
  // No path at all lists the top folder.
  if (folders.includes("")) groups.push([]);
  const onBase: string[] = [];
  for (const group of groups) {
    const listed = await git.run(["ls-tree", "-z", "--full-tree", baseTip, "--", ...group], at);
    for (const entry of splitOutput(listed.stdout, "nul")) {
      // `<mode> blob <object>\t<path>`: a folder or a submodule is no file.
      const file = /^\d+ blob [0-9a-f]+\t([\s\S]+)$/u.exec(entry)?.[1];
      if (file !== undefined) onBase.push(file);
    }
  }
  return takenNames(added, await changed("D"), onBase);
}
