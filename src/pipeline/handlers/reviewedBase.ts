/**
 * What the base branch looked like when a commit was reviewed.
 *
 * A review names the commit it read. Whether its answer may also hold after
 * the base branch was merged in depends on what the base has gained since,
 * and that can only be worked out if the base was written down at the time.
 */
import type { JsonObject, Logger, VerdictRecord } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";

import type { Scope } from "./common.js";

/** The member of a verdict's `detail` that holds the {@link ReviewedBase}. */
const BASE_DETAIL = "base";

/** The base branch of a pull request at the time of a review. */
export interface ReviewedBase {
  readonly branch: string;
  /** The newest commit of that branch. */
  readonly tip: string;
}

/**
 * Reads the base branch and its newest commit, or null when that fails.
 *
 * Invariant: a failure is logged and never stops the review. A verdict
 * without a base is as good as any other for the commit it names; it only
 * cannot be used for a later one.
 */
export async function readReviewedBase(
  scope: Pick<Scope, "host" | "repo">,
  pull: Pick<PullRequest, "baseBranch" | "headSha">,
  log: Logger,
): Promise<ReviewedBase | null> {
  const branch = pull.baseBranch;
  let reason = "missing";
  try {
    const tip = await scope.host.repo.branchHead(scope.repo, branch);
    if (tip !== null) return { branch, tip };
  } catch (error) {
    reason = error instanceof Error ? error.name : "error";
  }
  log.event("review.base-unknown", { head: pull.headSha, reason });
  return null;
}

/** The part of a verdict's `detail` that records `base`; empty when it is not known. */
export function baseDetail(base: ReviewedBase | null): JsonObject {
  return base === null ? {} : { [BASE_DETAIL]: { ...base } };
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
