/**
 * Looks at the merges of the base branch that are in a head already, whoever
 * made them, for changes of the base they left out. Host git only, read only.
 */
import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { compareSides, holdsChange } from "./lostBase.js";
import type { Sides } from "./lostBase.js";
import { isPlainlyGone } from "./plainlyGone.js";
import { assertFullSha } from "./refs.js";
import { mergeTrees } from "./treeMerge.js";

/**
 * Bounds for all merges of one head together. The check runs in the job of
 * the security scans, whose worker does nothing else meanwhile.
 *
 * - `merges`: how many are judged for the first time. A branch that took its
 *   base in every working day for half a year has about 130. One that git
 *   makes the same way costs a few short calls.
 * - `ms`: one that was settled by hand costs many calls, and two minutes is
 *   what a scan may add to a job without holding up the other pull requests.
 */
export const BASE_MERGE_LIMITS = { merges: 150, ms: 120_000 } as const;

/** Why a merge could not be judged. Reading it again gives the same answer. */
export type UnjudgedCause = "no-common-commit" | "too-many-merges" | "too-long";

/** A merge of the base branch. */
export interface BaseMerge {
  readonly merge: string;
  readonly parents: readonly string[];
  /** Those of the parents that are in the base branch now. */
  readonly fromBase: readonly string[];
}

/**
 * What one merge did, whatever came after it. Neither the commit nor its
 * parents ever change, so the answer can be kept: it holds as long as the
 * same parents count as the base's. Paths are untrusted.
 */
export interface JudgedMerge extends Pick<BaseMerge, "merge" | "fromBase"> {
  /** Files in which it left out a change of the base. Null: two of its sides have no commit in common. */
  readonly lost: readonly string[] | null;
  /** Files the base changed and the branch had deleted, or moved and rewritten. Nobody looked in the new place. */
  readonly gone: readonly string[];
}

/** A merge of the base from which something is missing, in the head as well. Paths are untrusted. */
export interface LostInMerge {
  readonly merge: string;
  /** Files in which a change of the base is plainly missing ({@link isPlainlyGone}). */
  readonly lost: readonly string[];
  /** Files in which it was not found, but it can have been moved or rewritten. */
  readonly unsure: readonly string[];
  readonly gone: JudgedMerge["gone"];
}

/** What the merges of the base in one head did. */
export interface BaseMerges {
  /** Every merge of the base in the head, newest first. */
  readonly merges: readonly BaseMerge[];
  /** Merges with something to name. One without is not listed. */
  readonly found: readonly LostInMerge[];
  readonly unjudged: readonly { readonly merge: string; readonly because: UnjudgedCause }[];
  /** What is known now about each merge by itself: to be handed in as `known` for the next head. */
  readonly judged: readonly JudgedMerge[];
}

export interface BaseMergesInput {
  readonly head: string;
  /** The tip of the base branch, read from the remote. */
  readonly baseTip: string;
  /** What an earlier call answered in `judged`. Only an entry for the same commit and sides is used. */
  readonly known?: readonly JudgedMerge[];
  /** Files that no side's lines are expected in, such as lockfiles. */
  readonly ignore?: (path: string) => boolean;
  /** Aborts when the time for all merges together is up. */
  readonly deadline: AbortSignal;
  readonly maxMerges?: number;
}

type Local = Pick<GitRunOptions, "cwd" | "gitDir" | "signal">;

/**
 * Every merge in `head` that has a parent in the base branch and is not in
 * the base itself, newest first.
 */
export async function listBaseMerges(
  git: GitRunner,
  local: Local,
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

const sorted = (paths: Iterable<string>): string[] => [...paths].sort((a, b) => (a < b ? -1 : 1));

/**
 * Compares every merge of the base branch in `head` with what git makes of
 * the same commits.
 *
 * Each merge is judged by itself, because git no longer looks for a commit
 * that an earlier merge brought in. A file counts when the merge left out a
 * change of the base and the same comparison with the head finds it missing
 * as well: a later commit can bring it back. One that removes the file or the
 * lines on purpose does not, as nothing here knows the purpose.
 *
 * Invariants:
 * - Only a parent that is in the base branch now is a side of the base. A
 *   merge without one is the pull request's own work.
 * - A merge that was not judged is in `unjudged`, never left out in silence.
 *   One of which it was not finished to ask what the head has counts as that.
 * - A git failure throws: it may pass, and it is no answer. So does the
 *   caller's own signal.
 */
export async function readBaseMerges(
  git: GitRunner,
  local: Local,
  input: BaseMergesInput,
): Promise<BaseMerges> {
  const { head, baseTip, deadline, maxMerges = BASE_MERGE_LIMITS.merges } = input;
  const signal = AbortSignal.any([deadline, ...(local.signal === undefined ? [] : [local.signal])]);
  const at: GitRunOptions = { ...local, signal, env: { GIT_LITERAL_PATHSPECS: "1" } };
  const merges = await listBaseMerges(git, local, { head, baseTip });
  const known = new Map((input.known ?? []).map((one) => [keyOf(one), one]));
  const counts = (path: string): boolean => input.ignore?.(path) !== true;
  const found: LostInMerge[] = [];
  const unjudged: { merge: string; because: UnjudgedCause }[] = [];
  const judged: JudgedMerge[] = [];
  let looked = 0;

  const look = async (one: BaseMerge): Promise<UnjudgedCause | null> => {
    let answer = known.get(keyOf(one));
    if (answer === undefined) {
      if (looked >= maxMerges) return "too-many-merges";
      looked += 1;
      answer = await judge(git, at, one);
    }
    judged.push(answer);
    if (answer.lost === null) return "no-common-commit";
    const lost = answer.lost.filter(counts);
    const gone = answer.gone.filter(counts);
    const still =
      lost.length === 0
        ? { lost: [], unsure: [] }
        : await missingInHead(git, at, one, { head, baseTip, lost });
    if (still.lost.length + still.unsure.length + gone.length > 0) {
      found.push({ merge: one.merge, ...still, gone });
    }
    return null;
  };

  for (const one of merges) {
    let because: UnjudgedCause | null = "too-long";
    if (!deadline.aborted) {
      try {
        because = await look(one);
      } catch (error) {
        // Only when nothing but the time was the reason: a failure of git is no answer.
        if (!deadline.aborted || local.signal?.aborted === true) throw error;
      }
    }
    if (because !== null) unjudged.push({ merge: one.merge, because });
  }
  local.signal?.throwIfAborted();
  return { merges, found, unjudged, judged };
}

const keyOf = ({ merge, fromBase }: Pick<BaseMerge, "merge" | "fromBase">): string =>
  [merge, ...fromBase].join(" ");

/** Each pair of a side of the base and another side. */
const pairsOf = ({ parents, fromBase }: BaseMerge) =>
  fromBase.flatMap((merged) =>
    parents.filter((parent) => parent !== merged).map((branch) => ({ merged, branch })),
  );

async function commonCommits(
  git: GitRunner,
  at: GitRunOptions,
  { branch, merged }: { readonly branch: string; readonly merged: string },
): Promise<readonly string[]> {
  const all = ["merge-base", "--all", branch, merged];
  return splitOutput((await git.run(all, { ...at, okExitCodes: [0, 1] })).stdout, "line");
}

/** What one merge did by itself. */
async function judge(git: GitRunner, at: GitRunOptions, one: BaseMerge): Promise<JudgedMerge> {
  const { merge, parents, fromBase } = one;
  const lost = new Set<string>();
  const gone = new Set<string>();
  for (const pair of pairsOf(one)) {
    const points = await commonCommits(git, at, pair);
    if (points.length === 0) return { merge, fromBase, lost: null, gone: [] };
    if (parents.length === 2 && (await isGitsOwn(git, at, { merge, ...pair }))) continue;
    for (const point of points) {
      const { merged, branch } = pair;
      const sides: Sides = { point, merged, remoteHead: branch, newHead: merge };
      const seen = await compareSides(git, at, sides);
      seen.missing.forEach((path) => lost.add(path));
      seen.gone.forEach((path) => gone.add(path));
    }
  }
  return { merge, fromBase, lost: sorted(lost), gone: sorted(gone) };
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
 * Those of the files `lost` in a merge that the same comparison finds missing
 * in the head as well, and how sure that is. A file that was changed again
 * where the base changed it collides here. That alone brings nothing back, so
 * the base's lines have to be in it.
 */
async function missingInHead(
  git: GitRunner,
  at: GitRunOptions,
  one: BaseMerge,
  { head, baseTip, lost }: { head: string; baseTip: string; lost: readonly string[] },
): Promise<Pick<LostInMerge, "lost" | "unsure">> {
  const plain = new Set<string>();
  const unsure = new Set<string>();
  for (const pair of pairsOf(one)) {
    for (const point of await commonCommits(git, at, pair)) {
      const sides: Sides = {
        ...{ point, merged: pair.merged, remoteHead: pair.branch, newHead: head },
      };
      const { missing, settled } = await compareSides(git, at, sides);
      for (const path of lost) {
        const still =
          missing.includes(path) ||
          (settled.includes(path) && !(await holdsChange(git, at, sides, path)));
        if (!still) continue;
        const sure = await isPlainlyGone(git, at, { ...sides, baseTip }, path);
        (sure ? plain : unsure).add(path);
      }
    }
  }
  return { lost: sorted(plain), unsure: sorted([...unsure].filter((path) => !plain.has(path))) };
}
