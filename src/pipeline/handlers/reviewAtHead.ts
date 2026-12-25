/**
 * The one answer to "what does the internal review say about this head?".
 * The fix handler and the merge gate both ask here: two rules would send one
 * head back and forth between them for ever.
 */
import type { VerdictLog, VerdictRecord } from "../../core/types.js";
import { SHADOW_EFFECT_FLAG } from "../../forge/writeGuard.js";

/** The verdict source name of the internal reviewer in the verdict log. */
export const INTERNAL_SOURCE = "internal";

/**
 * The verdict source under which a head whose blocking findings were all
 * declined on a trusted instruction is recorded as passed.
 */
export const DECLINE_SOURCE = "decline";

/**
 * The newest record at `head` that is an internal review or a pass from
 * accepted declines, or null. Pure.
 *
 * Invariants: a record of another head or another source never counts; a
 * later internal verdict outranks an earlier decline pass; and a decline pass
 * recorded in shadow mode (`detail.shadow`) counts only while `shadow` is
 * true, because its replies were never posted.
 */
export function newestReviewAt(
  records: readonly VerdictRecord[],
  head: string,
  shadow: boolean,
): VerdictRecord | null {
  let newest: VerdictRecord | null = null;
  for (const record of records) {
    if (record.headSha !== head) continue;
    if (record.source !== INTERNAL_SOURCE && record.source !== DECLINE_SOURCE) continue;
    const held = record.source === DECLINE_SOURCE && record.detail[SHADOW_EFFECT_FLAG] === true;
    if (held && !shadow) continue;
    // Records without a position (`seq`) are taken in the order given.
    if (newest === null || (record.seq ?? Infinity) >= (newest.seq ?? 0)) newest = record;
  }
  return newest;
}

/**
 * {@link newestReviewAt} over the stored verdicts of a head. `shadow` is
 * whether the repository is in shadow mode now. A failed read propagates: it
 * is never "no review".
 */
export async function reviewAtHead(
  verdicts: Pick<VerdictLog, "atHead">,
  threadKey: string,
  head: string,
  shadow: boolean,
): Promise<VerdictRecord | null> {
  return newestReviewAt(await verdicts.atHead(threadKey, head), head, shadow);
}
