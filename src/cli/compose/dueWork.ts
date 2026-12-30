import type { HailConfig } from "../../config/types.js";
import { PgTickSchedule, runDueTasks, startDueWork } from "../../core/tickSchedule.js";
import type { Clock, JobNeed, Logger, WorkerMode } from "../../core/types.js";
import type { ProcessBase } from "./base.js";
import { cleanHostTask, endOrphansTask } from "./cleanup.js";
import { dueTasksOf, scheduleOf } from "./scheduled.js";
import type { SettingsFile } from "./siteChangesTask.js";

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
  readonly capabilities: ReadonlySet<JobNeed>;
  readonly host: string;
  /** Reads the configuration file again. Absent: no change from the website is followed. */
  readonly settingsFile?: SettingsFile;
  /** When the host ends this process. Default: never. */
  readonly endsAt?: Date;
}

/** How long the due work after the last job may take: 0 when nothing may begin any more. Pure. */
export function endingLimitMs(now: Date, endsAt: Date | undefined): number {
  if (endsAt === undefined) return ENDING_LIMIT_MS;
  const left = endsAt.getTime() - now.getTime() - CLOSING_MS;
  return Math.min(ENDING_LIMIT_MS, Math.max(0, left));
}

type Round = (signal: AbortSignal) => Promise<void>;

/** What only this host can do: end left-over agents, and clean its disk. In loop mode the first pass comes at the start, due or not, when `cleanup.on_worker_start` says so. */
function hostRound(input: WorkerDueWorkInput): Round {
  const { config, clock, log, db, host, capabilities, mode } = input;
  const tasks = [endOrphansTask({ config, db, host }), cleanHostTask({ config, db, host })];
  const schedule = new PgTickSchedule(db, host);
  let evenIfNotDue = mode === "loop" && config.cleanup.on_worker_start;
  return async (signal) => {
    const options = { capabilities, clock, log, signal, evenIfNotDue };
    evenIfNotDue = false;
    await runDueTasks(tasks, schedule, options);
  };
}

/**
 * The scheduled work a worker does by itself, so that no installation needs a
 * timer beside its workers: what the installation shares, and on a worker
 * with workspaces the left-over agents and the disk of its own host. The two do not wait for each
 * other. In loop mode they run beside the jobs.
 *
 * @returns a function to call once after the last job, before the database is
 *   closed. In the other modes it does what is due then, unless a stop was
 *   requested, and ends at the next step after {@link endingLimitMs}: what
 *   is left waits for the next worker.
 */
export function workerDueWork(input: WorkerDueWorkInput): (stopped: boolean) => Promise<void> {
  const { config, clock, log, mode, capabilities } = input;
  const tasks = dueTasksOf(config, input, input.settingsFile);
  const schedule = scheduleOf(config, input.db);
  const rounds: Round[] = [
    (signal) => runDueTasks(tasks, schedule, { capabilities: new Set(), clock, log, signal }),
    ...(capabilities.has("workspace") ? [hostRound(input)] : []),
  ];
  const beside = mode === "loop" ? rounds.map((round) => startDueWork(clock, round)) : undefined;
  return async (stopped) => {
    if (beside !== undefined) {
      await Promise.all(beside.map((work) => work.stop()));
      return;
    }
    const limitMs = endingLimitMs(clock.now(), input.endsAt);
    if (stopped || limitMs === 0) return;
    const limit = new AbortController();
    const timer = clock.setTimer(() => {
      limit.abort();
    }, limitMs);
    try {
      await Promise.all(rounds.map((round) => round(limit.signal)));
    } finally {
      timer.cancel();
    }
  };
}
