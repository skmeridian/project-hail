import { assertCoverage } from "../../core/coverage.js";
import type { Job, JobKind, NewJob } from "../../core/types.js";
import { HOLD_REMINDER, INFORMATIONAL_NOTICES } from "../notices.js";

import { mayEndTheThread } from "./advisoryFix.js";
import { otherLiveJobs, TERMINAL_NOTICE_EFFECT } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone } from "./effect.js";
import { OVERDUE_LOOK } from "./stages.js";

/** Agent job kinds ended when a pull request closes or loses consent. */
export const WORK_KINDS: readonly JobKind[] = [
  "run.internal-review",
  "run.fixer",
  "run.external-review",
  "run.external-agent",
  "run.measure",
  "run.scan",
  "run.merge",
  "run.resolve-conflict",
  "run.update-branch",
];

/**
 * Whether a queued or claimed job is a step of the loop, so that nothing has
 * to be planned beside it. Pure.
 *
 * Invariant: only a job that itself leaves the thread with a job, a wait or a
 * notice counts. A comment or an event does not: it can end without planning
 * anything, and whoever relied on it would leave the thread to nobody.
 */
export function isLoopStep(job: Pick<Job, "kind" | "dedupeKey" | "payload">): boolean {
  if (mayEndTheThread(job)) return false;
  return WORK_KINDS.includes(job.kind) && !job.dedupeKey.endsWith(OVERDUE_LOOK);
}

/** Whether a queued or claimed job carries the thread: a step, the gate's late look, or the notice of a stop. Pure. */
export function carries(job: Pick<Job, "kind" | "payload">): boolean {
  if (mayEndTheThread(job)) return false;
  if (job.kind !== "run.notice") return WORK_KINDS.includes(job.kind);
  const kind = job.payload["notice"];
  // A reminder announces nothing: whoever relied on it would leave the thread to nobody.
  return kind !== HOLD_REMINDER && !INFORMATIONAL_NOTICES.some((known) => known === kind);
}

/**
 * What carries a thread at `head` beside the job `own`: a job, a wait or the
 * notice of a stop, else `uncovered`. `planned` are jobs the caller stores
 * with its own ending; one of another thread carries nothing here. Reads the
 * stores only, never the code host.
 */
export async function coverageOf(
  deps: HandlerDeps,
  scope: Scope,
  own: Job,
  at: { readonly threadKey: string; readonly head: string },
  planned: readonly NewJob[],
): Promise<string> {
  const { threadKey, head } = at;
  const jobs = [
    ...(await otherLiveJobs(deps, own)).filter(carries),
    ...planned
      .filter((job) => job.threadKey === threadKey)
      .map(() => ({ threadKey, state: "queued" as const })),
  ];
  const stop = { threadKey, kind: TERMINAL_NOTICE_EFFECT, key: head, head };
  const terminal = await isDone(deps, scope, stop);
  const report = assertCoverage({
    threads: [{ threadKey, head }],
    jobs,
    waits: await deps.waits.list(threadKey),
    notices: terminal ? [{ threadKey, head, terminal: true }] : [],
    now: deps.clock.now(),
  });
  return report.threads[0]?.state ?? "uncovered";
}
