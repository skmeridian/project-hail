/**
 * What a review was made on besides the commit: the base branch and the diff.
 *
 * A pull request can be pointed at another branch without a new commit, and
 * then it would change something else. So a review counts for its commit AND
 * for its base (ADR 0014). This module holds the record and the one rule that
 * reads it.
 */
import { createHash } from "node:crypto";

import type { JsonObject, Logger, VerdictRecord } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";

import type { Scope } from "./common.js";

/** The member of a verdict's `detail` that holds the {@link ReviewedBase}. */
const BASE_DETAIL = "base";

/** The base of a pull request at the time of a review. */
export interface ReviewedBase {
  /** The branch it pointed at. Null: it changed during the review, so only `diff` says what was read. */
  readonly branch: string | null;
  /** {@link diffHash} of the exact diff that was reviewed. Null for an external reviewer: nobody says which one it read. */
  readonly diff: string | null;
  /** The newest commit of that branch, or null when it could not be read. */
  readonly tip: string | null;
  /** Set when the answer is about what the branch holds, not only about the diff: the same diff on another branch proves nothing then. */
  readonly branchOnly?: true;
}

/** The base of a pull request now, for {@link countsOnBase}. */
export interface PresentBase {
  readonly branch: string;
  /** {@link diffHash} of the diff now. Null: not read, so only the branch can match. */
  readonly diff: string | null;
}

/** The identity of a diff: equal only for the same text, context lines included. */
export function diffHash(diff: string): string {
  return createHash("sha256").update(diff, "utf8").digest("hex");
}

/**
 * The base a review is made on, with the branch's newest commit read now.
 *
 * Invariant: a tip that cannot be read is logged, left null and stops
 * nothing. The review counts all the same; it only cannot be used for a
 * later commit.
 */
export async function readReviewedBase(
  scope: Pick<Scope, "host" | "repo">,
  pull: Pick<PullRequest, "baseBranch" | "headSha">,
  diff: string | null,
  log: Logger,
): Promise<ReviewedBase> {
  const branch = pull.baseBranch;
  const base = { branch, diff: diff === null ? null : diffHash(diff) };
  let reason = "missing";
  try {
    const tip = await scope.host.repo.branchHead(scope.repo, branch);
    if (tip !== null) return { ...base, tip };
  } catch (error) {
    reason = error instanceof Error ? error.name : "error";
  }
  log.event("review.base-unknown", { head: pull.headSha, reason });
  return { ...base, tip: null };
}

/**
 * Whether the diff of `base` may be another branch's than the one it names,
 * asked with the pull request as it is after the review (`now`). It may have
 * been pointed elsewhere and back while the diff was read. The diff is read
 * again only when the branch is the same and somebody touched the pull request.
 *
 * Invariant: a diff that cannot be read is never "the same". The review is
 * kept for its diff then, so nothing is lost when that turns out to be equal.
 */
export async function baseLeft(
  scope: Pick<Scope, "host" | "pr">,
  was: Pick<PullRequest, "baseBranch" | "updatedAt">,
  now: Pick<PullRequest, "baseBranch" | "updatedAt">,
  base: ReviewedBase,
): Promise<boolean> {
  if (now.baseBranch !== was.baseBranch) return true;
  if (now.updatedAt === was.updatedAt) return false;
  const diff = await scope.host.prs.diff(scope.pr).then(diffHash, () => null);
  return diff === null || diff !== base.diff;
}

/** The part of a verdict's `detail` that records `base`. */
export function baseDetail(base: ReviewedBase): JsonObject {
  return { [BASE_DETAIL]: { ...base } };
}

/** The same part of a stored verdict, for a record that stands on that verdict. */
export function baseDetailOf(record: Pick<VerdictRecord, "detail">): JsonObject {
  const base = record.detail[BASE_DETAIL];
  return base === undefined ? {} : { [BASE_DETAIL]: base };
}

/** A verdict's `detail` without its base: what the reviewer answered, whenever it was recorded. */
export function answerDetail(detail: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(detail).filter(([key]) => key !== BASE_DETAIL));
}

/** What a stored verdict says about its base, or null when it says nothing usable. Pure. */
export function reviewedBaseOf(record: Pick<VerdictRecord, "detail">): ReviewedBase | null {
  const base = record.detail[BASE_DETAIL];
  if (typeof base !== "object" || base === null || Array.isArray(base)) return null;
  const text = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  const { branch, diff, tip, branchOnly } = base as JsonObject;
  return {
    ...{ branch: text(branch), diff: text(diff), tip: text(tip) },
    ...(branchOnly === true ? { branchOnly: true as const } : {}),
  };
}

/**
 * Whether a verdict was given on the base the pull request has now. Pure.
 *
 * Invariant: the same branch, or the very same diff unless the verdict is
 * about its branch only. A verdict that names neither counts for no base, so
 * the review is made again.
 */
export function countsOnBase(record: Pick<VerdictRecord, "detail">, present: PresentBase): boolean {
  const base = reviewedBaseOf(record);
  if (base === null) return false;
  if (base.branch === present.branch) return true;
  return base.branchOnly !== true && base.diff !== null && base.diff === present.diff;
}

/**
 * The base of `pull` now. The diff is read only when one of `records` was
 * given at this head on another base, because only then can it decide.
 *
 * Invariants:
 * - A diff that cannot be read throws. It is never "the same".
 * - While this branch has a verdict about its own content, only its own
 *   verdicts count: a pass from another branch does not outrank that one.
 */
export async function presentBase(
  scope: Pick<Scope, "host" | "pr">,
  pull: Pick<PullRequest, "baseBranch" | "headSha">,
  records: readonly Pick<VerdictRecord, "headSha" | "detail">[],
): Promise<PresentBase> {
  const branch = pull.baseBranch;
  const bases = records
    .filter((record) => record.headSha === pull.headSha)
    .map(reviewedBaseOf)
    .filter((base) => base !== null);
  const own = bases.some((base) => base.branchOnly === true && base.branch === branch);
  const elsewhere =
    !own &&
    bases.some((base) => base.branchOnly !== true && base.diff !== null && base.branch !== branch);
  return { branch, diff: elsewhere ? diffHash(await scope.host.prs.diff(scope.pr)) : null };
}
