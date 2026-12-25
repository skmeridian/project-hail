import { readUnstartedSteps } from "../../core/unstartedSteps.js";
import type { Db } from "../../core/db.js";
import type { Job, JobStore, NewJob } from "../../core/types.js";

import { bindHeldRepos } from "./expiredWaits.js";
import type { HeldReposDeps } from "./expiredWaits.js";

/**
 * How long a step may wait for a worker that can run it. Longer than two
 * agent runs of the default time limit in a row, so that a worker busy elsewhere is
 * not taken for a missing one, and short enough to be told the same day.
 */
export const START_WITHIN_MS = 6 * 60 * 60_000;
/** How many steps one sweep announces; the rest follow at the next one. */
const STEPS_PER_SWEEP = 100;

/** What {@link unstartedStepsSweep} is built from. */
export interface UnstartedStepsDeps extends HeldReposDeps {
  readonly db: Pick<Db, "query">;
  readonly jobs: Pick<JobStore, "enqueue">;
  readonly now: () => Date;
}

/** The one message about a step that no worker has started. */
function waitingNotice(job: Job): NewJob {
  const { headSha } = job.payload;
  return {
    kind: "run.notice",
    threadKey: job.threadKey,
    dedupeKey: `${job.threadKey}:run.notice:step-waiting:${job.id}`,
    payload: {
      ...{ notice: "step-waiting", reason: `no-worker-for-${job.kind.replace(/^run\./u, "")}` },
      ...(typeof headSha === "string" ? { headSha } : {}),
      waitingJobId: job.id,
      detail: `The step ${job.kind} has been queued for more than ${String(START_WITHIN_MS / 3_600_000)} hours, and in that time no worker that can run such steps started one. There are two likely causes: no worker was started with \`hail worker --capabilities agent\`, or one runs but its disk is too full, and its log says \`disk.blocked\`. Ask the operator to check both. The step stays queued and starts by itself once a worker takes it.`,
    },
  };
}

/**
 * Announces the steps that wait for a worker nobody runs, and answers how
 * many. A worker with short capabilities can do this for the missing one.
 *
 * Invariants:
 * - One message for each waiting job; a message that could not be posted is
 *   tried again a bounded number of times. The job stays queued: this ends
 *   nothing and starts nothing.
 * - Only for repositories this instance holds, under the lease read now.
 * - Where such a worker did start something for one of these repositories in
 *   that time, the step waits its turn and nothing is said.
 */
export function unstartedStepsSweep(deps: UnstartedStepsDeps): () => Promise<number> {
  return () =>
    deps.decisions.run(async () => {
      const cutoff = new Date(deps.now().getTime() - START_WITHIN_MS);
      const { steps, servedThreads } = await readUnstartedSteps(deps.db, cutoff, STEPS_PER_SWEEP);
      if (steps.length === 0) return 0;
      const holds = await bindHeldRepos(deps);
      if (servedThreads.some(holds)) return 0;
      const waiting = steps.filter((job) => holds(job.threadKey));
      for (const job of waiting) await deps.jobs.enqueue(waitingNotice(job));
      return waiting.length;
    });
}
