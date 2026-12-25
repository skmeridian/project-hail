import type { HailConfig } from "../../config/types.js";
import { runDueTasks, startDueWork } from "../../core/tickSchedule.js";
import type { DueWork } from "../../core/tickSchedule.js";
import type { Clock, Logger, WorkerMode } from "../../core/types.js";
import type { ProcessBase } from "./base.js";
import { dueTasksOf, scheduleOf } from "./scheduled.js";

/** The longest a run-once or drain worker spends on due work after its last job. */
export const ENDING_LIMIT_MS = 60_000;

/** What {@link workerDueWork} stands on. */
export interface WorkerDueWorkInput extends Pick<ProcessBase, "db" | "forges"> {
  readonly config: HailConfig;
  readonly clock: Clock;
  readonly log: Logger;
  readonly mode: WorkerMode;
}

/**
 * The scheduled work a worker does by itself, so that no installation needs a
 * timer beside its workers. In loop mode it runs beside the jobs.
 *
 * @returns a function to call once after the last job, before the database is
 *   closed. In the other modes it does what is due then, unless a stop was
 *   requested, and ends at the next step after {@link ENDING_LIMIT_MS}: what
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
    if (stopped) return;
    const limit = new AbortController();
    const timer = clock.setTimer(() => {
      limit.abort();
    }, ENDING_LIMIT_MS);
    try {
      await round(limit.signal);
    } finally {
      timer.cancel();
    }
  };
}
