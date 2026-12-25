import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { NewJob } from "../../core/types.js";

import { noticeJob } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import type { HandlerFactory } from "./registry.js";

/** The one reason code of a limit warning: with the head it is the notice's identity. */
export const LIMIT_WARNING_REASON = "size-limit-passed";

/**
 * Wraps a handler so that a warning of the loop governor is told to the pull
 * request: when the governor lets a round run and warns, the handler's
 * outcome gains one `run.notice` job.
 *
 * Invariants:
 * - At most one warning per commit, however many rounds, handlers and
 *   retries ask: the job and the effect that posts it are both keyed by the
 *   head and by one reason code, whatever the warning says.
 * - A warning changes nothing else: the governor's answer reaches the
 *   handler as it is, and the outcome keeps its kind and its follow-ups.
 * - A handler that throws announces nothing. Its retry asks again.
 */
export function announceWarnings(create: HandlerFactory): HandlerFactory {
  return (deps: HandlerDeps) => async (ctx) => {
    const notices = new Map<string, NewJob>();
    const loopGovernor: HandlerDeps["loopGovernor"] = async (question) => {
      const verdict = await deps.loopGovernor(question);
      if (verdict.action === "continue" && verdict.warning !== undefined) {
        const { threadKey, headSha: head } = question;
        const notice = { kind: "limit-warning", reason: LIMIT_WARNING_REASON, head } as const;
        notices.set(head, noticeJob(threadKey, { ...notice, detail: verdict.warning }));
      }
      return verdict;
    };
    const outcome: OutcomeWithFollowUps = await create({ ...deps, loopGovernor })(ctx);
    if (notices.size === 0) return outcome;
    return { ...outcome, followUps: [...(outcome.followUps ?? []), ...notices.values()] };
  };
}
