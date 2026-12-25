import type { Db } from "../../core/db.js";
import type { Job, JobStore, Logger, NewJob } from "../../core/types.js";
import { readUnstartedSteps, workersFor } from "../../core/unstartedSteps.js";
import type { UnstartedStep, WorkersFor } from "../../core/unstartedSteps.js";
import { PRESENCE_ALIVE_MS } from "../../core/workerPresence.js";
import type { WorkerPresence, WorkerPresenceStore } from "../../core/workerPresence.js";

import { bindHeldRepos } from "./expiredWaits.js";
import type { HeldReposDeps } from "./expiredWaits.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** How many steps one sweep announces; the rest follow at the next one. */
const STEPS_PER_SWEEP = 100;
/** The longest time between two log lines about the same trouble. */
const REPEAT_AT_MOST_MS = 6 * HOUR_MS;
/** How long a step waits where only one scheduled run is known: a day, and time for the run itself. */
const FIRST_SCHEDULE_MS = 26 * HOUR_MS;

/** How long a step may wait before somebody is told; see `jobs` in the configuration. */
export interface StartWithin {
  /** While no worker that can take it is running (`jobs.notify_no_worker_after`). */
  readonly noWorkerMs: number;
  /** While such workers run and none is free (`jobs.notify_busy_after`). */
  readonly busyMs: number;
}

/** What {@link unstartedStepsSweep} is built from. */
export interface UnstartedStepsDeps extends HeldReposDeps {
  readonly db: Pick<Db, "query">;
  readonly jobs: Pick<JobStore, "enqueue">;
  readonly presence: Pick<WorkerPresenceStore, "list">;
  readonly within: StartWithin;
  readonly log: Logger;
  readonly now: () => Date;
}

/** Why a step waits: who could take it, or that the sign-in of its agent is in use by other runs. */
type Waiting = WorkersFor | { readonly is: "account-busy" };

/**
 * Whether a step has waited long enough to be announced. Pure.
 *
 * Invariants:
 * - What is announced was true for the whole time. A restart is not a missing
 *   worker, and a worker that has just come up is not a busy one, however
 *   long the step has waited before.
 * - Between two scheduled runs nothing is wrong. The limit there is twice the
 *   usual time between them, and never less than for a busy worker, so a
 *   schedule that stopped is still announced.
 */
export function overdue(
  waitingSince: Date,
  workers: Waiting,
  { noWorkerMs, busyMs }: StartWithin,
  now: Date,
): boolean {
  const passed = (from: Date, ms: number): boolean => now.getTime() - from.getTime() >= ms;
  switch (workers.is) {
    case "account-busy":
      return passed(waitingSince, busyMs);
    case "running":
      return passed(waitingSince, busyMs) && passed(workers.since, busyMs);
    case "scheduled": {
      const usual = workers.everyMs === null ? FIRST_SCHEDULE_MS : 2 * workers.everyMs;
      return passed(waitingSince, Math.max(busyMs, usual));
    }
    case "missing":
      return (
        passed(waitingSince, noWorkerMs) &&
        (workers.lastSeen === null || passed(workers.lastSeen, noWorkerMs))
      );
  }
}

/** A time for people: whole hours from two hours on, minutes below. */
function spoken(ms: number): string {
  return ms >= 2 * HOUR_MS
    ? `${String(Math.floor(ms / HOUR_MS))} hours`
    : `${String(Math.floor(ms / MINUTE_MS))} minutes`;
}

/** What to say, for people. Fixed wording: no text of a pull request. */
function detailOf({ job, since }: UnstartedStep, workers: Waiting, now: Date): string {
  const step = `The step ${job.kind} has been waiting for ${spoken(now.getTime() - since.getTime())}.`;
  const later = "The step stays queued and starts by itself once a worker takes it.";
  switch (workers.is) {
    case "account-busy":
      return `${step} It needs a free place in the sign-in its agent uses, and other runs are using it. Nothing is broken. The operator can raise \`accounts.<name>.max_runs\`, or set \`accounts.<name>.when_busy: failover\` so that another agent takes over. The step starts by itself when a place is free.`;
    case "running":
      return `${step} A worker that can run it is running, but none was free for it. An agent may work for more than an hour, so this need not be a fault. If it goes on, the operator can look for \`disk.blocked\` in the worker's log or start another worker. ${later}`;
    case "scheduled":
      return `${step} Workers that can run it are started on a schedule here, and none has taken it. The last one was seen at ${workers.lastSeen.toISOString()}. Ask the operator to check that the schedule still runs. ${later}`;
    case "missing": {
      const last =
        workers.lastSeen === null
          ? ""
          : ` The last one was seen at ${workers.lastSeen.toISOString()}.`;
      return `${step} No worker that can run it is running.${last} Ask the operator to start \`hail worker --mode loop --capabilities agent\`. ${later}`;
    }
  }
}

/** The one message about a step that no worker has started. Its reason never changes, so a commit has one. */
function waitingNotice(job: Job, detail: string): NewJob {
  const { headSha } = job.payload;
  return {
    kind: "run.notice",
    threadKey: job.threadKey,
    dedupeKey: `${job.threadKey}:run.notice:step-waiting:${job.id}`,
    payload: {
      ...{ notice: "step-waiting", reason: "step-not-started" },
      ...(typeof headSha === "string" ? { headSha } : {}),
      ...{ waitingJobId: job.id, detail },
    },
  };
}

/**
 * Announces the steps that no worker takes, and answers how many. A worker
 * with short capabilities can do this for the missing one.
 *
 * Invariants:
 * - The step stays queued: this ends nothing and starts nothing.
 * - On a pull request there is one message per commit, however many steps
 *   wait there. For the operator the log repeats `step.waiting` at growing
 *   intervals, six hours apart at most, for as long as it lasts.
 * - Only for repositories this instance holds, under the lease read now.
 * - A `loop` that has only just started says nothing yet: where everything
 *   is started at once, the other workers have not signed in.
 */
export function unstartedStepsSweep(deps: UnstartedStepsDeps): (selfId: string) => Promise<number> {
  const { within, log } = deps;
  const first = Math.min(within.noWorkerMs, within.busyMs);
  // Only the spacing of log lines. Losing it repeats one of them early.
  let repeat = { afterMs: first, at: 0 };
  const starting = (processes: readonly WorkerPresence[], selfId: string, now: Date): boolean =>
    processes.some(
      ({ workerId, mode, startedAt }) =>
        workerId === selfId &&
        mode === "loop" &&
        now.getTime() - startedAt.getTime() < PRESENCE_ALIVE_MS,
    );
  return (selfId) =>
    deps.decisions.run(async () => {
      const now = deps.now();
      const cutoff = new Date(now.getTime() - first);
      const steps = await readUnstartedSteps(deps.db, cutoff, STEPS_PER_SWEEP);
      const processes = steps.length === 0 ? [] : await deps.presence.list();
      if (starting(processes, selfId, now)) return 0;
      const own = processes.filter(({ instanceId }) => instanceId === deps.instanceId);
      const holds = steps.length === 0 ? () => false : await bindHeldRepos(deps);
      const late = steps
        .filter(({ job }) => holds(job.threadKey))
        .map((step): { readonly step: UnstartedStep; readonly workers: Waiting } => ({
          step,
          workers: step.accountBusy ? { is: "account-busy" } : workersFor(step.job.kind, own),
        }))
        .filter(({ step, workers }) => overdue(step.since, workers, within, now));
      const fresh = late.filter(({ step }) => !step.told);
      for (const { step, workers } of fresh) {
        await deps.jobs.enqueue(waitingNotice(step.job, detailOf(step, workers, now)));
      }
      const [worst] = [...late].sort((a, b) => a.step.since.getTime() - b.step.since.getTime());
      if (worst === undefined) {
        repeat = { afterMs: first, at: 0 };
      } else if (now.getTime() >= repeat.at) {
        log.event("step.waiting", {
          ...{ count: late.length, kind: worst.step.job.kind, workers: worst.workers.is },
          waited_seconds: Math.round((now.getTime() - worst.step.since.getTime()) / 1000),
        });
        repeat = {
          at: now.getTime() + repeat.afterMs,
          afterMs: Math.min(repeat.afterMs * 2, REPEAT_AT_MOST_MS),
        };
      }
      return fresh.length;
    });
}
