/**
 * Looks at the merges of the base branch that are in a head already, whoever
 * made them, for changes of the base they left out. Host git only, read only.
 */
import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { compareSides, holdsChange } from "./lostBase.js";
import type { Sides } from "./lostBase.js";
import { assertFullSha } from "./refs.js";
import { mergeTrees } from "./treeMerge.js";

/**
 * Bounds for all merges of one head together. The check runs in the job of
 * the security scans, whose worker does nothing else meanwhile.
 *
 * - `merges`: a branch that took its base in every working day for half a year
 *   has about 130. One that git makes the same way costs a few short calls.
 * - `ms`: one that was settled by hand costs many calls, and two minutes is
 *   what a scan may add to a job without holding up the other pull requests.
 */
export const BASE_MERGE_LIMITS = { merges: 150, ms: 120_000 } as const;

/** Why a merge could not be judged. Reading it again gives the same answer. */
export type UnjudgedCause = "no-common-commit" | "too-many-merges" | "too-long";

/** A merge of the base from which something is missing. Paths are untrusted. */
export interface LostInMerge {
  readonly merge: string;
  /** Files in which a change of the base was lost by this merge, and is not in the head either. */
  readonly lost: readonly string[];
  /** Files the base changed and the branch had deleted, or moved and rewritten. Nobody looked in the new place. */
  readonly gone: readonly string[];
}

/** A merge of the base branch. */
export interface BaseMerge {
  readonly merge: string;
  readonly parents: readonly string[];
  /** Those of the parents that are in the base branch now. */
  readonly fromBase: readonly string[];
}

/** What the merges of the base in one head did. */
export interface BaseMerges {
  /** Every merge of the base in the head, newest first. */
  readonly merges: readonly BaseMerge[];
  /** Merges with something lost or gone. One with neither is not listed. */
  readonly found: readonly LostInMerge[];
  readonly unjudged: readonly { readonly merge: string; readonly because: UnjudgedCause }[];
}

export interface BaseMergesInput {
  readonly head: string;
  /** The tip of the base branch, read from the remote. */
  readonly baseTip: string;
  /** Files that no side's lines are expected in, such as lockfiles. */
  readonly ignore?: (path: string) => boolean;
  /** Milliseconds, from any start. */
  readonly now: () => number;
  readonly limits?: { readonly merges: number; readonly ms: number };
}

/**
 * Every merge in `head` that has a parent in the base branch and is not in
 * the base itself, newest first. What {@link readBaseMerges} finds in a head
 * depends on this list alone, so equal lists for two tips of the base have
 * equal answers.
 */
export async function listBaseMerges(
  git: GitRunner,
  local: Pick<GitRunOptions, "cwd" | "gitDir" | "signal">,
  { head, baseTip }: Pick<BaseMergesInput, "head" | "baseTip">,
): Promise<readonly BaseMerge[]> {
  assertFullSha(head, "the head commit");
  assertFullSha(baseTip, "the tip of the base branch");
  const range = ["--topo-order", "--parents", head, "--not", baseTip];
  const listed = splitOutput((await git.run(["rev-list", ...range], local)).stdout, "line");
  const commits = listed.map((line) => line.split(" "));
  // Everything the head has and the base has not. A parent that is not among them is in the base.
  const own = new Set(commits.map(([commit]) => commit));
  return commits.flatMap(([merge = "", ...parents]) => {
    const fromBase = parents.filter((parent) => !own.has(parent));
    return parents.length > 1 && fromBase.length > 0 ? [{ merge, parents, fromBase }] : [];
  });
}

const sorted = (paths: ReadonlySet<string>): string[] =>
  [...paths].sort((a, b) => (a < b ? -1 : 1));

/**
 * Compares every merge of the base branch in `head` with what git makes of
 * the same commits.
 *
 * Each merge is judged by itself, because git no longer looks for a commit
 * that an earlier merge brought in. A file counts as lost when the merge left
 * out a change of the base and the same comparison with the head finds it
 * missing as well: a later commit can bring it back. One that removes the
 * file or the lines on purpose does not, as nothing here knows the purpose.
 *
 * Invariants:
 * - Only a parent that is in the base branch now is a side of the base. A
 *   merge without one is the pull request's own work.
 * - A merge that was not judged is in `unjudged`, never left out in silence.
 * - A git failure throws: it may pass, and it is no answer.
 */
export async function readBaseMerges(
  git: GitRunner,
  local: Pick<GitRunOptions, "cwd" | "gitDir" | "signal">,
  input: BaseMergesInput,
): Promise<BaseMerges> {
  const { head, baseTip, now, limits = BASE_MERGE_LIMITS } = input;
  const at: GitRunOptions = { ...local, env: { GIT_LITERAL_PATHSPECS: "1" } };
  const start = now();
  const merges = await listBaseMerges(git, local, { head, baseTip });
  const found: LostInMerge[] = [];
  const unjudged: { merge: string; because: UnjudgedCause }[] = [];
  let looked = 0;
  for (const { merge, parents, fromBase } of merges) {
    if (looked >= limits.merges) unjudged.push({ merge, because: "too-many-merges" });
    else if (now() - start >= limits.ms) unjudged.push({ merge, because: "too-long" });
    else {
      looked += 1;
      const seen = await judge(git, at, { merge, parents, fromBase, head });
      if (seen === null) unjudged.push({ merge, because: "no-common-commit" });
      else {
        const judged = (path: string): boolean => input.ignore?.(path) !== true;
        const [lost, gone] = [seen.lost.filter(judged), seen.gone.filter(judged)];
        if (lost.length + gone.length > 0) found.push({ merge, lost, gone });
      }
    }
  }
  return { merges, found, unjudged };
}

interface OneMerge extends BaseMerge {
  readonly head: string;
}

/** What one merge lost; null when two of its sides have no commit in common. */
async function judge(
  git: GitRunner,
  at: GitRunOptions,
  { merge, parents, fromBase, head }: OneMerge,
): Promise<Omit<LostInMerge, "merge"> | null> {
  const lost = new Set<string>();
  const gone = new Set<string>();
  for (const merged of fromBase) {
    for (const branch of parents.filter((parent) => parent !== merged)) {
      const common = await git.run(["merge-base", "--all", branch, merged], {
        ...at,
        okExitCodes: [0, 1],
      });
      const points = splitOutput(common.stdout, "line");
      if (points.length === 0) return null;
      if (parents.length === 2 && (await isGitsOwn(git, at, { merge, branch, merged }))) continue;
      for (const point of points) {
        const sides: Sides = { point, merged, remoteHead: branch, newHead: merge };
        const seen = await compareSides(git, at, sides);
        seen.gone.forEach((path) => gone.add(path));
        if (seen.missing.length === 0) continue;
        const still = await missingInHead(git, at, { ...sides, newHead: head });
        seen.missing.filter(still).forEach((path) => lost.add(path));
      }
    }
  }
  return { lost: sorted(lost), gone: sorted(gone) };
}

/** Whether the merge is exactly what git makes of its two parents. Then nothing was left out by hand. */
async function isGitsOwn(
  git: GitRunner,
  at: GitRunOptions,
  { merge, branch, merged }: { merge: string; branch: string; merged: string },
): Promise<boolean> {
  const { tree, conflictedPaths } = await mergeTrees(git, at, {
    ...{ ours: branch, theirs: merged, attributesFrom: merged },
  });
  if (conflictedPaths.length > 0) return false;
  return tree === (await git.text(["rev-parse", "--verify", `${merge}^{tree}`], at));
}

/**
 * The same comparison with the head as the result. A file that was changed
 * again where the base changed it collides here. That alone brings nothing
 * back, so the base's lines have to be in it.
 */
async function missingInHead(
  git: GitRunner,
  at: GitRunOptions,
  sides: Sides,
): Promise<(path: string) => boolean> {
  const { missing, settled } = await compareSides(git, at, sides);
  const still = new Set(missing);
  for (const path of settled) if (!(await holdsChange(git, at, sides, path))) still.add(path);
  return (path) => still.has(path);
}
