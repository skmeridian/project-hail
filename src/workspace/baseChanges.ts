/** What the base branch did, since the branch point, to the files a pull request changes. Host git only. */
import { assertSealed } from "./agentRepo.js";
import { nearestFiles, nearestHunks, splitHunks } from "./baseHunks.js";
import type { BothSides } from "./baseHunks.js";
import { parseNumstat, pathGroups } from "./changeFacts.js";
import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { assertFullSha } from "./refs.js";
import type { Workspace } from "./types.js";

/** How much of the base's side is read. Every file on both sides is named, whatever the limits are. */
export interface BaseChangeLimits {
  /** Files shown with the base's diff: those in which the base worked nearest to the pull request. */
  readonly maxFiles: number;
  /** Lines of diffs in all. A very long line counts as several. */
  readonly maxLines: number;
}

/** One file changed on both sides. Path and diff are text of the repository: untrusted. */
export interface BaseChangedFile {
  readonly path: string;
  /** The id of its contents at the tip of the base. Null: not there. */
  readonly blob: string | null;
  /** The base's diff since the branch point, or its hunks nearest to the pull request's. Null: nothing shown. */
  readonly diff: string | null;
  /** True when `diff` leaves hunks out. */
  readonly partial: boolean;
}

/** The files a pull request changes and its base changed too, since the two parted. */
export interface BaseChanges {
  readonly mergeBase: string;
  readonly baseTip: string;
  /** Never empty, sorted by path. */
  readonly files: readonly BaseChangedFile[];
}

/**
 * Most files whose diffs are compared to find the nearest, unless `maxFiles`
 * is higher. Two git commands each and no model. With more files than that,
 * those with the smallest diffs are compared and the others are only named.
 */
export const MAX_COMPARED_FILES = 200;

/** A larger file is only named: its diff could be larger than what one git command may print. */
const MAX_BLOB_BYTES = 1024 * 1024;

const HOW = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative"];

/**
 * Reads what the base did to the files the workspace's head changes. Null when
 * no file was changed on both sides, which costs a few git commands and no
 * model. `"unknown"` when the two have no commit in common: then there is no
 * "since", and a caller must not take it for null.
 *
 * Invariants:
 * - Both sides are compared with the same commit, their merge base. A base
 *   branch that was merged into the head since then is therefore no change.
 * - Only commits are read, never the working tree; paths are passed literally.
 * - A git failure throws. "Nothing changed" is never a guess.
 */
export async function readBaseChanges(
  git: GitRunner,
  workspace: Workspace,
  baseTip: string,
  limits: BaseChangeLimits,
  signal?: AbortSignal,
): Promise<BaseChanges | "unknown" | null> {
  assertFullSha(baseTip, "the base tip");
  await assertSealed(workspace.gitDir, workspace.gitDirSeal);
  const at: GitRunOptions = {
    ...{ cwd: workspace.hostDir, gitDir: workspace.gitDir },
    env: { GIT_LITERAL_PATHSPECS: "1" },
    ...(signal === undefined ? {} : { signal }),
  };
  const { headSha } = workspace;
  // Exit code 1: no commit in common, also in a history that was cut short.
  const shared = await git.run(["merge-base", baseTip, headSha], { ...at, okExitCodes: [0, 1] });
  const mergeBase = shared.stdout.trim();
  if (mergeBase === "") return "unknown";
  if (mergeBase === baseTip) return null;

  const named = await git.run(["diff", "--name-only", "-z", ...HOW, mergeBase, headSha, "--"], at);
  const own = new Set(splitOutput(named.stdout, "nul"));
  const counted = await git.run(["diff", "--numstat", "-z", ...HOW, mergeBase, baseTip, "--"], at);
  const both = parseNumstat(counted.stdout).filter((entry) => own.has(entry.path));
  if (both.length === 0) return null;

  const tooLarge = new Set<string>();
  /** The ids of the files at a commit; notes the ones that are too large. */
  const blobsAt = async (commit: string): Promise<ReadonlyMap<string, string>> => {
    const blobs = new Map<string, string>();
    for (const group of pathGroups(both.map((entry) => entry.path))) {
      const list = ["ls-tree", "-l", "-z", "--full-tree", commit, "--", ...group];
      for (const entry of splitOutput((await git.run(list, at)).stdout, "nul")) {
        const [, id = "", size = "", path = ""] =
          /^\d+ \w+ ([0-9a-f]+) +(\d+|-)\t([\s\S]*)$/u.exec(entry) ?? [];
        blobs.set(path, id);
        if (Number(size) > MAX_BLOB_BYTES) tooLarge.add(path);
      }
    }
    return blobs;
  };
  await blobsAt(mergeBase);
  await blobsAt(headSha);
  const blobs = await blobsAt(baseTip);

  const shortest = both
    .flatMap(({ path, added, deleted }) =>
      added === null || deleted === null || tooLarge.has(path)
        ? []
        : [{ path, changed: added + deleted }],
    )
    .sort((a, b) => a.changed - b.changed || (a.path < b.path ? -1 : 1));
  const sides: BothSides[] = [];
  // With no line or no file to spend nothing can be shown, so nothing is read.
  const nothing = limits.maxLines === 0 || limits.maxFiles === 0;
  const compared = nothing ? 0 : Math.max(MAX_COMPARED_FILES, limits.maxFiles);
  for (const { path } of shortest.slice(0, compared)) {
    const diff = async (context: string, tip: string) =>
      splitHunks((await git.run(["diff", context, ...HOW, mergeBase, tip, "--", path], at)).stdout);
    sides.push({ path, own: await diff("-U0", headSha), base: await diff("-U3", baseTip) });
  }
  const shown = nearestHunks(nearestFiles(sides, limits.maxFiles), limits.maxLines);
  return {
    ...{ mergeBase, baseTip },
    files: both
      .map(({ path }) => ({
        ...{ path, blob: blobs.get(path) ?? null },
        ...{ diff: shown.get(path)?.text ?? null, partial: (shown.get(path)?.left ?? 0) > 0 },
      }))
      .sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
}
