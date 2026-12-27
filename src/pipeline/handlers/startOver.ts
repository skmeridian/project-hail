/**
 * Starting a thread over at a head it has been at before: on a person's
 * `retry`, and when the pull request was pointed at another base branch.
 */
import { reopenAdvisoryRound } from "./advisoryFix.js";
import { retryExternal } from "./externalChain.js";
import { CLEAR_CONFLICT_EFFECT } from "./clearConflict.js";
import { NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT, UPDATE_ENDED_EFFECT } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { FINISHED_EFFECT, RECONCILE_EFFECT } from "./finished.js";
import { LEFT_OPEN_EFFECT } from "./fixWork.js";
import { GATE_WAIT_EFFECT, SCAN_WAIT_EFFECT } from "./gate.js";
import { MERGE_CHANGED_EFFECT, MERGE_WAITED_EFFECT } from "./mergeIo.js";
import { COMMENT_WAIT_EFFECT } from "./newComments.js";
import { FOREIGN_ENTRY, FOREIGN_GONE_CLOCK } from "./queueForeign.js";
import { SCAN_ENDED_EFFECT, SCAN_TRY_EFFECT } from "./scan.js";

/**
 * Voids what stands at `head` and would keep it from another round: the
 * notices, the clocks and counts of its waits, what is known of its scans, and
 * that the loop is finished there or its work was planned again. A fix round
 * for an advisory answer that was never answered is given out again. With
 * `askAgain` the external reviewers may be asked again.
 *
 * Invariant: verdicts, counts of rounds and the record of a merge stay.
 */
export async function voidStops(
  deps: HandlerDeps,
  threadKey: string,
  head: string,
  askAgain: boolean,
): Promise<void> {
  for (const kind of [
    ...[FOREIGN_ENTRY, FOREIGN_GONE_CLOCK, NOTICE_EFFECT, TERMINAL_NOTICE_EFFECT],
    ...[UPDATE_ENDED_EFFECT, LEFT_OPEN_EFFECT, CLEAR_CONFLICT_EFFECT],
    ...[GATE_WAIT_EFFECT, COMMENT_WAIT_EFFECT, SCAN_WAIT_EFFECT, SCAN_ENDED_EFFECT],
    ...[SCAN_TRY_EFFECT, FINISHED_EFFECT, RECONCILE_EFFECT],
    ...[MERGE_WAITED_EFFECT, MERGE_CHANGED_EFFECT],
  ]) {
    await deps.effects.clearHead(threadKey, kind, head);
  }
  await reopenAdvisoryRound(deps, threadKey, head);
  if (askAgain) await retryExternal(deps, threadKey, head);
}
