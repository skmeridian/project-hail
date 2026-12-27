/**
 * The host's record of the fix claims it verified on review threads, and the
 * gate's question whether one still holds.
 */
import { z } from "zod";

import type { HandlerContext } from "../../core/types.js";
import { classifyError } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import type { VerifiedFixInput } from "../gate/inputs.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone, standingRow } from "./effect.js";

/**
 * The effect kind of the record, keyed by the review thread and the claimed
 * commit in lower case. The gate accepts a `Fixed in <sha>` reply on a thread
 * only when there is one.
 */
export const FIX_VERIFIED_EFFECT = "fix-verified";

const recorded = z.object({ commit: z.string(), test: z.string(), head: z.string() });

/** One verified claim. */
export interface VerifiedFix {
  readonly threadKey: string;
  /** The id of the review thread the claim answers. */
  readonly thread: string;
  readonly commit: string;
  readonly test: string;
  /** The head the claim was measured on. */
  readonly head: string;
}

const keyOf = (threadKey: string, thread: string, commit: string) => ({
  ...{ threadKey, kind: FIX_VERIFIED_EFFECT, key: `${thread}:${commit.toLowerCase()}` },
});

/**
 * Records a claim the host verified. Not bound to the head, so a retry
 * command at that head does not take the answer from a thread that is
 * resolved already.
 */
export function recordVerifiedFix(
  deps: HandlerDeps,
  scope: Scope,
  { threadKey, thread, commit, test, head }: VerifiedFix,
): Promise<void> {
  const key = keyOf(threadKey, thread, commit);
  return markDone(deps, scope, key, { commit: commit.toLowerCase(), test, head });
}

/** Whether the host has this fix on record for this thread, whatever the head is now. */
export function isFixRecorded(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  { thread, sha }: Omit<VerifiedFixInput, "at">,
): Promise<boolean> {
  return isDone(deps, scope, keyOf(threadKey, thread, sha));
}

/**
 * Whether the host verified the fix that a reply on a review thread names:
 * on the head of `pull` (`measured`), or on another one while this head has
 * the commit in its history (`contained`). Null when neither holds.
 *
 * Invariants:
 * - Only the host's own record counts, for this thread and this commit. A
 *   record that cannot be understood is none.
 * - At another head than the measured one the commit has to be found in that
 *   head's history, in a checkout of the host's own that is released again.
 *   Where that cannot be looked up, as on a worker without a workspace, the
 *   fix is not verified.
 * - `contained` does not say that the fix is still in effect: a later commit
 *   may undo it. The look-up is made only when the caller can use the answer.
 * - A read that may work next time throws, so the job is tried again.
 */
export async function isFixVerified(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "job" | "signal">,
  scope: Scope,
  pull: PullRequest,
  fix: { readonly thread: string; readonly sha: string },
  laterHeads: boolean,
  history: Map<string, boolean>,
): Promise<VerifiedFixInput["at"] | null> {
  const { threadKey } = ctx.job;
  const row = await standingRow(deps, scope, keyOf(threadKey, fix.thread, fix.sha));
  const read = recorded.safeParse(row?.detail);
  if (row?.state !== "confirmed" || !read.success) return null;
  const { commit, head } = read.data;
  if (commit !== fix.sha.toLowerCase()) return null;
  const { headSha } = pull;
  if (headSha === head) return "measured";
  if (!laterHeads) return null;
  if (headSha.toLowerCase() === commit) return "contained";
  return (await headContains(deps, ctx, pull, commit, history)) ? "contained" : null;
}

/**
 * Whether the head of `pull` has `commit` in its history, looked up in a
 * checkout of the host's own that is released again. False where it cannot be
 * looked up. A read that may work next time throws.
 *
 * `history` holds the answers for this head, yes and no: whether one commit
 * contains another never changes, so each is looked up once in a job.
 */
export async function headContains(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "job" | "signal">,
  pull: PullRequest,
  commit: string,
  history: Map<string, boolean>,
): Promise<boolean> {
  const known = history.get(commit);
  if (known !== undefined) return known;
  const has = await lookUp(deps, ctx, pull, commit);
  history.set(commit, has);
  return has;
}

async function lookUp(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "job" | "signal">,
  pull: PullRequest,
  commit: string,
): Promise<boolean> {
  const { threadKey, id: jobId } = ctx.job;
  const { headSha } = pull;
  try {
    const checkout = await deps.agentStep.checkouts.acquire({
      ...{ pull, headSha, threadKey, jobId, profile: "read-only", signal: ctx.signal },
    });
    try {
      return await checkout.contains(commit);
    } finally {
      await checkout.release();
    }
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (classifyError(error).retryClass !== "fatal") throw error;
    return false;
  }
}
