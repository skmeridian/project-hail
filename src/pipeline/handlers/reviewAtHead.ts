/**
 * The one answer to "what does the internal review say about this head?".
 * The fix handler and the merge gate both ask here: two rules would send one
 * head back and forth between them for ever.
 */
import type { VerdictLog, VerdictRecord } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";

import type { Scope } from "./common.js";
import { countsOnBase, presentBase } from "./reviewedBase.js";
import type { PresentBase } from "./reviewedBase.js";

/** The verdict source name of the internal reviewer in the verdict log. */
export const INTERNAL_SOURCE = "internal";

/**
 * An older version recorded a pass under this source when the fixer had
 * declined every blocking finding.
 *
 * Invariant: such a row counts for nothing. The fixer cannot answer for the
 * review; only a new review or a person can.
 */
const DECLINE_SOURCE = "decline";

/**
 * The verdict source of a review of a commit that exists only in shadow mode.
 *
 * Invariant: no rule that lets a pull request go on reads this source, in any
 * write mode. So such a verdict counts for nothing once the repository is
 * live, nor when the same commit is later pushed by somebody.
 */
export const UNPUSHED_SOURCE = "internal-unpushed";

/** The verdict sources Hail itself writes. A row under any other name is an external reviewer's. */
export const OWN_SOURCES: readonly string[] = [INTERNAL_SOURCE, DECLINE_SOURCE, UNPUSHED_SOURCE];

/**
 * The newest record at `head` that is an internal review, or null. Pure.
 *
 * Invariant: a record of another head, another base (`countsOnBase`) or
 * another source never counts, whatever verdict it carries.
 */
export function newestReviewAt(
  records: readonly VerdictRecord[],
  head: string,
  present: PresentBase,
): VerdictRecord | null {
  let newest: VerdictRecord | null = null;
  for (const record of records) {
    if (record.headSha !== head) continue;
    if (record.source !== INTERNAL_SOURCE) continue;
    if (!countsOnBase(record, present)) continue;
    // Records without a position (`seq`) are taken in the order given.
    if (newest === null || (record.seq ?? Infinity) >= (newest.seq ?? 0)) newest = record;
  }
  return newest;
}

/**
 * {@link newestReviewAt} over the stored verdicts, for the pull request as it
 * was just read. A failed read propagates: it is never "no review".
 *
 * Invariant: the whole history is read, not the newest row of each source. A
 * review on another base may be the newest row and must not hide one that
 * counts.
 */
export async function reviewAtHead(
  verdicts: Pick<VerdictLog, "history">,
  scope: Pick<Scope, "host" | "pr">,
  pull: Pick<PullRequest, "baseBranch" | "headSha">,
  threadKey: string,
): Promise<VerdictRecord | null> {
  const records = await verdicts.history(threadKey);
  return newestReviewAt(records, pull.headSha, await presentBase(scope, pull, records));
}
