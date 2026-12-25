import type { Handler } from "../../core/types.js";
import { limitNoticeKind } from "../limits/verdict.js";
import { roundBrakeNotice } from "../notices.js";

import { ignore, isOutcome } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { stepJob } from "./stages.js";
import { consentStop, openStage, stopJob } from "./stageKit.js";
import type { StageOutcome, StageTarget } from "./stageKit.js";

/** Log event of a measuring job that ended without acting. */
const EVENT = "measure.skipped";

/**
 * Asks the loop governor for one more `step` of the external stage: null, or
 * the outcome that ends the job instead.
 *
 * Invariants: a fix is only planned here, its own job asks again; a request
 * to a reviewer is not, so its size must be known. An `advisory` stage never
 * holds a pull request back: the thread goes on to the gate.
 */
export async function externalLimit(
  deps: HandlerDeps,
  target: StageTarget,
  threadKey: string,
  step: "fix" | "external",
): Promise<StageOutcome | null> {
  const head = target.pull.headSha;
  const planning = step === "fix" ? ({ planning: true } as const) : {};
  const loop = await deps.loopGovernor({ threadKey, headSha: head, step, ...planning });
  if (loop.action === "continue") return null;
  if (deps.stages(target.repo).external === "advisory") {
    const summary = `not asked again (${loop.reason}, advisory)`;
    const followUps = [stepJob("run.merge", threadKey, head)];
    return { kind: "done", reason: "external-limited", summary, followUps };
  }
  const context = { threadKey, head, retryTag: target.settings.tags.retry };
  const kind = limitNoticeKind(loop.action);
  const notice = roundBrakeNotice(context, loop.reason, loop.detail, kind);
  if (loop.action === "park" && loop.until > deps.clock.now()) {
    await deps.waits.wait(threadKey, head, loop.reason, ["command", "push"], loop.until, {
      // A park at a limit waits for a person, who is told now: asking the governor again would
      // only park it again, and the end of the wait adds nothing to the notice that stands.
      onExpiry: "notice",
    });
    const summary = `parked by the loop governor (${loop.reason})`;
    return { kind: "done", reason: "external-parked", summary, followUps: [stopJob(notice)] };
  }
  const summary = "the loop limit was reached";
  return { kind: "done", reason: notice.reason, summary, followUps: [stopJob(notice)] };
}

/**
 * The handler of `run.measure`: the step before the external review of a
 * repository without an internal one. The request to a reviewer is a short
 * job and may run where there is no git, so the size of the change is
 * measured and stored here, on a worker with a workspace.
 *
 * Invariants:
 * - No model is called and nobody is asked. The only results are the stored
 *   size and the next job, or the stop of a limit.
 * - A change that cannot be measured throws: the job is retried and ends
 *   with one failure notice. It never goes on to a reviewer.
 * - The external review asks the governor again, so a job that is repeated
 *   or late changes nothing.
 */
export function measureHandler(deps: HandlerDeps): Handler {
  return async (ctx): Promise<StageOutcome> => {
    const { threadKey } = ctx.job;
    const target = await openStage(deps, ctx, EVENT);
    if (isOutcome(target)) return target;
    const head = target.pull.headSha;
    if (deps.stages(target.repo).external === "off") {
      const skipped = ignore(ctx, EVENT, "stage-off", "external review is switched off here");
      return { ...skipped, followUps: [stepJob("run.merge", threadKey, head)] };
    }
    const withheld = await consentStop(deps, ctx, EVENT, target.pr);
    if (withheld !== null) return withheld;
    const limited = await externalLimit(deps, target, threadKey, "external");
    if (limited !== null) return limited;
    return {
      kind: "done",
      reason: "measured",
      summary: "the size of the change is within the limits",
      followUps: [stepJob("run.external-review", threadKey, head)],
    };
  };
}
