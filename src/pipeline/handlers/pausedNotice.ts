/** The one message a waiting pull request gets while its agents are paused until a person acts. */
import type { BreakerRecord, HandlerContext } from "../../core/types.js";
import { scopeKey } from "../budget.js";
import { buildNotice } from "../notices.js";
import type { Notice } from "../types.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { postNotice } from "./postNotice.js";

/** Why an agent was paused, in words. The breaker's own reason is a code. */
const WHY: Readonly<Record<string, string>> = {
  "usage-exhausted": "its usage allowance ran out",
  auth: "it is signed out or its key was refused",
  outdated: "its program is too old",
};

/**
 * Builds the notice. Pure.
 *
 * Invariant: the reason code is constant, so the notice's key is the head
 * alone: a review and a fix that wait at the same commit, or a second agent
 * that is paused meanwhile, do not add another.
 */
export function pausedNotice(
  threadKey: string,
  head: string,
  held: readonly BreakerRecord[],
): Notice {
  const names = held.map(({ scope, scopeId }) => scopeKey(scope, scopeId));
  const why = held.map(({ scope, scopeId, reason, openedAt }) => {
    const cause = WHY[reason] ?? reason;
    return `${scopeKey(scope, scopeId)} is paused since ${openedAt.toISOString()}: ${cause}.`;
  });
  return buildNotice({
    kind: "runner-paused",
    threadKey,
    head,
    reason: "agent-paused",
    what: "This pull request waits: every agent that could take the next step is paused until a person resumes one.",
    why: why.join(" "),
    actions: [
      "Fix the cause, or wait until the allowance is back.",
      `Then run ${names.map((name) => `\`hail breaker clear ${name}\``).join(" or ")} where Hail runs. ` +
        "Waiting pull requests continue after that.",
    ],
  });
}

/**
 * Posts {@link pausedNotice} for a job that is about to wait.
 *
 * Invariants:
 * - At most one per head, whatever number of jobs wait there and however
 *   often each looks again: it goes through the notice's once-only effect.
 * - It is not a stop: no terminal notice is recorded, so the pull request
 *   goes on by itself once the agent is resumed.
 * - A post that fails is logged and does not change what the job does. It
 *   still waits, and the next time it looks the post is tried again.
 */
export async function announcePause(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "lease" | "log">,
  scope: Scope,
  at: { readonly threadKey: string; readonly head: string },
  held: readonly BreakerRecord[],
): Promise<void> {
  const notice = pausedNotice(at.threadKey, at.head, held);
  try {
    const result = await postNotice(deps, ctx, scope, notice);
    ctx.log.event("notice.waiting", { notice: notice.kind, head: at.head, result });
  } catch (error) {
    ctx.log.event("notice.waiting-failed", {
      head: at.head,
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}
