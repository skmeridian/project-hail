/** Finds changes of the base branch that a merge of it left out. Host git only. */
import { splitHunks } from "./baseHunks.js";
import type { GitRunner, GitRunOptions } from "./git.js";
import { GitError, splitOutput } from "./git.js";
import { mergeTrees } from "./treeMerge.js";

/** How two commits are compared: nothing a repository configures has a say. */
export const HOW = [
  "--no-renames",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-relative",
];
/** The author of commits that exist only to be compared and are never on a branch. */
const NOBODY = { name: "hail", email: "hail@localhost" };

/** What became of the base's changes in a merge of the run. */
export interface MergedBase {
  /** Files in which a change of the base was not found. `unknown`: the two sides have no commit in common. */
  readonly lost: readonly string[] | "unknown";
  /**
   * How many files, in which both sides collided, now are neither what the
   * branch had nor what the base has. In these a part of the base's change
   * can be missing without being in `lost`.
   */
  readonly settledByHand: number;
  /**
   * Those of them that the base changed and the branch no longer has at that
   * path. The branch deleted the file, or moved it and rewrote so much that
   * git no longer sees the move: then nobody has looked for the base's change
   * in the new place. Untrusted paths.
   */
  readonly goneFromBranch: readonly string[];
}

/**
 * The files of which a change of the base branch is not in `newHead`, though
 * the run merged that commit of the base in.
 *
 * The base's change since the branch point is merged into the new head once
 * more. Where that adds something, the head lacks it. A file in which the two
 * collide was worked on by hand: it counts only when it still is exactly what
 * the branch had before and the base's change is not in that either. A file
 * the base changed and the run deleted counts too, but not one the branch had
 * deleted before. What is named in `rebuilt`, the lockfiles that hold exactly
 * what the host's own rebuild left, is not judged: no side's lines are in it.
 *
 * Invariants:
 * - Every commit of the base that came in counts, by whichever merge of the
 *   run, and it is looked for in the commit that is about to be pushed.
 * - `baseTip` comes from the remote. A merge of another commit is the run's
 *   own change and is judged as such.
 * - A file moved together with the base's change can be named although nothing
 *   is missing: "not found" is all this says.
 * - A git failure throws. "Nothing is missing" is never a guess.
 */
export async function readMergedBase(
  git: GitRunner,
  local: Pick<GitRunOptions, "cwd" | "gitDir" | "signal">,
  heads: { readonly remoteHead: string; readonly newHead: string },
  baseTip: (() => Promise<string>) | undefined,
  rebuilt: readonly string[] = [],
): Promise<MergedBase> {
  const { remoteHead, newHead } = heads;
  const none: MergedBase = { lost: [], settledByHand: 0, goneFromBranch: [] };
  if (baseTip === undefined) return none;
  const at: GitRunOptions = { ...local, env: { GIT_LITERAL_PATHSPECS: "1" } };
  const range = ["--max-count=1", "--min-parents=2", newHead, "--not", remoteHead];
  const merges = await git.run(["rev-list", ...range], { ...at, okExitCodes: [0, 128] });
  if (merges.stdout.trim() === "") return none;
  /** Exit code 1: no commit in common. */
  const common = async (one: string, other: string): Promise<string[]> => {
    const all = ["merge-base", "--all", one, other];
    return splitOutput((await git.run(all, { ...at, okExitCodes: [0, 1] })).stdout, "line");
  };
  const lost = new Set<string>();
  const settled = new Set<string>();
  const gone = new Set<string>();
  for (const merged of await common(newHead, await baseTip())) {
    if (await git.test(["merge-base", "--is-ancestor", merged, remoteHead], at)) continue;
    const points = await common(remoteHead, merged);
    if (points.length === 0) return { ...none, lost: "unknown" };
    for (const point of points) {
      const found = await compareSides(git, at, { point, merged, remoteHead, newHead });
      const judged = (path: string): boolean => !rebuilt.includes(path);
      found.missing.filter(judged).forEach((path) => lost.add(path));
      found.settled.filter(judged).forEach((path) => settled.add(path));
      found.gone.filter(judged).forEach((path) => gone.add(path));
    }
  }
  const sorted = (paths: ReadonlySet<string>): string[] =>
    [...paths].sort((a, b) => (a < b ? -1 : 1));
  return { lost: sorted(lost), settledByHand: settled.size, goneFromBranch: sorted(gone) };
}

/** The commits of one comparison. */
export interface Sides {
  /** Where the branch left the base. */
  readonly point: string;
  /** The commit of the base that was merged in. */
  readonly merged: string;
  readonly remoteHead: string;
  readonly newHead: string;
}

/** Looks once for the change `point`..`merged` in `newHead`. */
export async function compareSides(
  git: GitRunner,
  at: GitRunOptions,
  sides: Sides,
): Promise<Readonly<Record<"missing" | "settled" | "gone", readonly string[]>>> {
  const { point, merged, remoteHead, newHead } = sides;
  // The new head already descends from the merged commit, so git would find nothing to merge. Two
  // commits with the same trees, both made from the branch point, are merged instead. Unlike the
  // option `--merge-base` (git 2.40) that works with every git a worker starts with.
  const commit = async (tree: string, ...parent: string[]): Promise<string> => {
    const from = parent.flatMap((one) => ["-p", one]);
    const id = await git.text(["rev-parse", "--verify", `${tree}^{tree}`], at);
    return git.text(["commit-tree", ...from, "-m", "compare", id], { ...at, identity: NOBODY });
  };
  const root = await commit(point);
  const { tree, conflictedPaths } = await mergeTrees(git, at, {
    ours: await commit(newHead, root),
    theirs: await commit(merged, root),
    attributesFrom: merged,
  });
  const differs = await git.run(["diff", "--name-only", "-z", ...HOW, newHead, tree, "--"], at);
  const collided = new Set(conflictedPaths);
  const missing = splitOutput(differs.stdout, "nul").filter((path) => !collided.has(path));

  const settled: string[] = [];
  const gone: string[] = [];
  for (const path of collided) {
    const now = await entryAt(git, at, newHead, path);
    if (now === (await entryAt(git, at, merged, path))) continue;
    const was = await entryAt(git, at, remoteHead, path);
    if (now === "") {
      // A file the branch itself had deleted before stays deleted: that is its change, and nobody lost it.
      const byBranch = was === "" && (await entryAt(git, at, point, path)) !== "";
      (byBranch ? settled : missing).push(path);
      if (byBranch) gone.push(path);
    } else if (now !== was) settled.push(path);
    else if (!(await holdsChange(git, at, sides, path))) missing.push(path);
  }
  return { missing, settled, gone };
}

/** Mode, type and id of what is at `path`; empty when nothing is. */
export async function entryAt(
  git: GitRunner,
  at: GitRunOptions,
  commit: string,
  path: string,
): Promise<string> {
  const listed = await git.run(["ls-tree", "-z", "--full-tree", commit, "--", path], at);
  return listed.stdout.split("\t")[0] ?? "";
}

/**
 * The lines of a file; null when there is none, or none that git can show: a
 * submodule, or a file longer than any output that is taken. Every other
 * failure throws, a timeout too: it says nothing about the file.
 */
export async function linesAt(
  git: GitRunner,
  at: GitRunOptions,
  commit: string,
  path: string,
): Promise<readonly string[] | null> {
  if (!(await entryAt(git, at, commit, path)).includes(" blob ")) return null;
  try {
    return (await git.run(["cat-file", "blob", `${commit}:${path}`], at)).stdout.split("\n");
  } catch (error) {
    if (error instanceof GitError && error.tooLong) return null;
    throw error;
  }
}

/**
 * Whether the base's change of a file is in the new head's version, line by
 * line: every line it added is there as often as in the base, and none it
 * removed is there more often. Endings of lines count. False for a binary
 * file, and for one that git cannot show.
 *
 * @throws when git fails: a slow or broken git is no "it is not there"
 */
export async function holdsChange(
  git: GitRunner,
  at: GitRunOptions,
  { point, merged, newHead }: Sides,
  path: string,
): Promise<boolean> {
  let patch: string;
  try {
    patch = (await git.run(["diff", "-U0", ...HOW, point, merged, "--", path], at)).stdout;
  } catch (error) {
    if (error instanceof GitError && error.tooLong) return false;
    throw error;
  }
  const lines = splitHunks(patch).hunks.flatMap(({ text }) => text.split("\n").slice(1));
  const changed = lines.filter((line) => /^[+-]/u.test(line));
  if (changed.length === 0) return false;
  const countIn = async (commit: string): Promise<ReadonlyMap<string, number> | null> => {
    const all = await linesAt(git, at, commit, path);
    if (all === null) return (await entryAt(git, at, commit, path)) === "" ? new Map() : null;
    const counts = new Map<string, number>();
    for (const line of all) counts.set(line, (counts.get(line) ?? 0) + 1);
    return counts;
  };
  const [base, head] = [await countIn(merged), await countIn(newHead)];
  if (base === null || head === null) return false;
  return changed.every((line) => {
    const text = line.slice(1);
    const difference = (head.get(text) ?? 0) - (base.get(text) ?? 0);
    return line.startsWith("+") ? difference >= 0 : difference <= 0;
  });
}
