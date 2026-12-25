import type { HailConfig } from "../../config/types.js";
import { runDueTasks, startDueWork } from "../../core/tickSchedule.js";
import type { DueWork } from "../../core/tickSchedule.js";
import type { Clock, Logger, WorkerMode } from "../../core/types.js";
import type { ProcessBase } from "./base.js";
import { dueTasksOf, scheduleOf } from "./scheduled.js";

/** The longest a run-once or drain worker spends on due work after its last job. */
export const ENDING_LIMIT_MS = 60_000;
/** What a worker with a time limit keeps to give its leases back and close, after the due work. */
export const CLOSING_MS = 10_000;

/** What {@link workerDueWork} stands on. */
export interface WorkerDueWorkInput extends Pick<ProcessBase, "db" | "forges"> {
  readonly config: HailConfig;
  readonly clock: Clock;
  readonly log: Logger;
  readonly mode: WorkerMode;
  /** When the host ends this process. Default: never. */
  readonly endsAt?: Date;
}

/** How long the due work after the last job may take: 0 when nothing may begin any more. Pure. */
export function endingLimitMs(now: Date, endsAt: Date | undefined): number {
  if (endsAt === undefined) return ENDING_LIMIT_MS;
  const left = endsAt.getTime() - now.getTime() - CLOSING_MS;
  return Math.min(ENDING_LIMIT_MS, Math.max(0, left));
}

/**
 * The scheduled work a worker does by itself, so that no installation needs a
 * timer beside its workers. In loop mode it runs beside the jobs.
 *
 * @returns a function to call once after the last job, before the database is
 *   closed. In the other modes it does what is due then, unless a stop was
 *   requested, and ends at the next step after {@link endingLimitMs}: what
 *   is left waits for the next worker.
 */
export function workerDueWork(input: WorkerDueWorkInput): (stopped: boolean) => Promise<void> {
  const { config, clock, log, mode } = input;
  const tasks = dueTasksOf(config, input);
  const schedule = scheduleOf(config, input.db);
  const round = (signal: AbortSignal): Promise<void> =>
    runDueTasks(tasks, schedule, { capabilities: new Set(), clock, log, signal });
  const beside: DueWork | undefined = mode === "loop" ? startDueWork(clock, round) : undefined;
  return async (stopped) => {
    if (beside !== undefined) return beside.stop();
    const limitMs = endingLimitMs(clock.now(), input.endsAt);
    if (stopped || limitMs === 0) return;
    const limit = new AbortController();
    const timer = clock.setTimer(() => {
      limit.abort();
    }, limitMs);
    try {
      await round(limit.signal);
    } finally {
      timer.cancel();
    }
  };
}
