import { assertSealed } from "./agentRepo.js";
import type { GitRunner } from "./git.js";
import { splitOutput } from "./git.js";
import { assertFullSha } from "./refs.js";
import { mergeTrees } from "./treeMerge.js";
import type { Workspace } from "./types.js";

/**
 * How the anchor commit was cleared. Only `external-review` can start a
 * chain: an approval the bot's own reviewer gave, or one that was itself
 * carried, is not a basis for skipping a review.
 */
export type AnchorOrigin = "external-review" | "internal-review" | "carried";

/** Facts about one commit on the way from the head back to the anchor. */
export interface CarryHop {
  readonly commit: string;
  readonly parents: readonly string[];
  /** How many of the parents are already on the base branch. */
  readonly parentsOnBase: number;
  /** The parent on the pull request side; null unless exactly one parent is on the base. */
  readonly prParent: string | null;
  /** The parent that came from the base; null unless exactly one parent is on the base. */
  readonly baseParent: string | null;
  /** True when redoing the merge of the two parents is clean and yields exactly this commit's tree. */
  readonly treeIsCleanMerge: boolean;
  /** Files the pull request side changed since the two parents diverged. */
  readonly prFiles: readonly string[];
  /** Files the base side changed since the two parents diverged. */
  readonly baseFiles: readonly string[];
}

/** Everything `decideCarry` judges, read from git by the host. */
export interface CarryFacts {
  /** The current head, which has no verdict of its own. */
  readonly head: string;
  readonly anchor: { readonly sha: string; readonly origin: AnchorOrigin };
  /** Hops from the head backwards. Empty when the head is the anchor. */
  readonly hops: readonly CarryHop[];
}

/** Limits for a carry. */
export interface CarryOptions {
  /** The most base merges an approval may be carried across. */
  readonly maxHops: number;
}

/** Why an approval was not carried. Stable identifiers for logs. */
export type CarryRefusal =
  | "anchor-not-accepted"
  | "too-many-hops"
  | "chain-broken"
  | "not-a-merge"
  | "ambiguous-parents"
  | "not-a-clean-merge"
  | "files-overlap";

/** The decision: carry the anchor's approval to the head, or review again. */
export type CarryDecision =
  | { readonly carry: true; readonly hops: number }
  | { readonly carry: false; readonly reason: CarryRefusal; readonly at?: string };

/**
 * Decides whether an approval of the anchor commit still holds for the
 * head. It does only when every commit between them is a base merge that
 * provably changed nothing the review looked at:
 *
 * - each commit has exactly two parents, exactly one of them on the base;
 * - its tree is exactly what a clean merge of those parents produces, so
 *   nothing was edited by hand inside the merge;
 * - the files the base brought in and the files the pull request changed
 *   are disjoint (compared without regard to letter case);
 * - the chain is unbroken, ends at the anchor and is at most `maxHops` long;
 * - the anchor is a commit an external review approved; an internal or a
 *   carried approval never starts a chain.
 *
 * Anything else, including facts that do not line up, is "review again".
 * Pure: the same facts always give the same decision.
 */
export function decideCarry(facts: CarryFacts, options: CarryOptions): CarryDecision {
  if (facts.anchor.origin !== "external-review") {
    return { carry: false, reason: "anchor-not-accepted" };
  }
  if (facts.hops.length > options.maxHops) return { carry: false, reason: "too-many-hops" };
  let expected = facts.head;
  for (const hop of facts.hops) {
    const at = hop.commit;
    if (hop.commit !== expected) return { carry: false, reason: "chain-broken", at };
    if (hop.parents.length !== 2) return { carry: false, reason: "not-a-merge", at };
    if (hop.parentsOnBase !== 1 || hop.prParent === null || hop.baseParent === null) {
      return { carry: false, reason: "ambiguous-parents", at };
    }
    if (!hop.parents.includes(hop.prParent) || !hop.parents.includes(hop.baseParent)) {
      return { carry: false, reason: "chain-broken", at };
    }
    if (!hop.treeIsCleanMerge) return { carry: false, reason: "not-a-clean-merge", at };
    const incoming = new Set(hop.baseFiles.map((file) => file.toLowerCase()));
    if (hop.prFiles.some((file) => incoming.has(file.toLowerCase()))) {
      return { carry: false, reason: "files-overlap", at };
    }
    expected = hop.prParent;
  }
  if (expected !== facts.anchor.sha) return { carry: false, reason: "chain-broken", at: expected };
  return { carry: true, hops: facts.hops.length };
}

/** What the fact reader is asked. Every commit named must already be in the host's git directory. */
export interface CarryQuery {
  /** The workspace whose host git directory is read. */
  readonly workspace: Workspace;
  readonly head: string;
  readonly anchor: { readonly sha: string; readonly origin: AnchorOrigin };
  /** The base branch's current tip. */
  readonly baseTip: string;
  /** Reading stops one hop past this, which is enough for the decision to refuse. */
  readonly maxHops: number;
  readonly signal?: AbortSignal;
}

/**
 * Reads the carry facts by walking from the head towards the anchor along
 * the pull request side of each merge. It reads and never decides; it stops
 * at the anchor, at the first commit that is not a base merge, or one hop
 * past the limit.
 *
 * Every git call runs in the host's own git directory, after its seal was
 * checked, with no working tree. The merges are redone in memory there, so
 * a merge driver or filter that attributes name is never defined and never
 * runs, and only the attributes of the base count (see `mergeTrees`): the pull
 * request can neither run a driver nor make a conflicting merge look clean. A git failure throws, so an unreadable
 * repository can never look like a provable carry.
 */
export async function readCarryFacts(git: GitRunner, query: CarryQuery): Promise<CarryFacts> {
  for (const sha of [query.head, query.anchor.sha, query.baseTip]) assertFullSha(sha, "a commit");
  await assertSealed(query.workspace.gitDir, query.workspace.gitDirSeal);
  const local = {
    cwd: query.workspace.hostDir,
    gitDir: query.workspace.gitDir,
    ...(query.signal === undefined ? {} : { signal: query.signal }),
  };
  const names = async (from: string, to: string): Promise<string[]> =>
    splitOutput(
      (await git.run(["diff", "--name-only", "--no-renames", "-z", from, to], local)).stdout,
      "nul",
    );
  const hops: CarryHop[] = [];
  let current = query.head;
  while (current !== query.anchor.sha && hops.length <= query.maxHops) {
    const [, ...parents] = (
      await git.text(["rev-list", "--parents", "-n", "1", current], local)
    ).split(" ");
    const onBase: string[] = [];
    for (const parent of parents) {
      if (await git.test(["merge-base", "--is-ancestor", parent, query.baseTip], local)) {
        onBase.push(parent);
      }
    }
    const baseParent = parents.length === 2 && onBase.length === 1 ? (onBase[0] ?? null) : null;
    const prParent =
      baseParent === null ? null : (parents.find((parent) => parent !== baseParent) ?? null);
    if (baseParent === null || prParent === null) {
      hops.push({
        commit: current,
        parents,
        parentsOnBase: onBase.length,
        prParent: null,
        baseParent: null,
        treeIsCleanMerge: false,
        prFiles: [],
        baseFiles: [],
      });
      break;
    }
    const redone = await mergeTrees(git, local, {
      ...{ ours: prParent, theirs: baseParent, attributesFrom: baseParent },
    });
    const tree = await git.text(["rev-parse", "--verify", `${current}^{tree}`], local);
    const forkPoint = await git.text(["merge-base", prParent, baseParent], local);
    hops.push({
      commit: current,
      parents,
      parentsOnBase: 1,
      prParent,
      baseParent,
      treeIsCleanMerge: redone.conflictedPaths.length === 0 && redone.tree === tree,
      prFiles: await names(forkPoint, prParent),
      baseFiles: await names(forkPoint, baseParent),
    });
    current = prParent;
  }
  return { head: query.head, anchor: query.anchor, hops };
}
