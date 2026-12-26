import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone, standingRow } from "./effect.js";
import { MERGE_EFFECT, READY_EFFECT } from "./mergeIo.js";

/** The record that the loop has nothing left to do at a head (key: the head), where no other record says so. */
export const FINISHED_EFFECT = "loop-finished";

/**
 * What `reconcile.repo` did about a head, each `{ at, jobId }`: planned it again
 * (key: the head), told that the work was lost twice (`<head>:told`), saw it
 * idle after a step (`<head>:idle:<step>`) and told that (`<head>:idle-told`).
 */
export const RECONCILE_EFFECT = "reconcile-planned";

/**
 * Records that the loop ended at `head` although the pull request is still
 * open, no notice was due and nothing is waited for. Every ending that leaves
 * no job, no wait, no notice and no merge record must call it, or
 * `reconcile.repo` takes the pull request for lost work.
 */
export function markFinished(
  deps: HandlerDeps,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  head: string,
): Promise<void> {
  return markDone(deps, scope, { threadKey, kind: FINISHED_EFFECT, key: head, head });
}

/**
 * Whether the loop is finished at `head`: the merge was made, held back in
 * shadow mode or left to the code host, a person was told that the pull
 * request is ready, or {@link markFinished} was called.
 *
 * Invariants:
 * - What was finished in shadow mode is not finished once the repository is live.
 * - A place in the merge queue does not count: Hail follows it with a job of
 *   its own, and without that job nobody does.
 */
export async function finishedAt(
  deps: HandlerDeps,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  head: string,
): Promise<boolean> {
  const about = { threadKey, key: head, head };
  const merge = await standingRow(deps, scope, { ...about, kind: MERGE_EFFECT });
  if (merge?.state === "confirmed") {
    const { state, mode } = merge.detail ?? {};
    if (state === "merged" || (state === "requested" && mode !== "queue")) return true;
  }
  for (const kind of [READY_EFFECT, FINISHED_EFFECT]) {
    if (await isDone(deps, scope, { ...about, kind })) return true;
  }
  return false;
}
