import { errorText } from "./retry.js";
import type { Clock, JobNeed, JobStore, Logger, TickTask } from "./types.js";

/** What happened to one task in a tick. */
export interface TickTaskReport {
  readonly id: string;
  /** `skipped` means the task did not run at all; `reason` says why. */
  readonly status: "done" | "failed" | "skipped";
  readonly summary?: string;
  readonly counts?: Readonly<Record<string, number>>;
  /** For `skipped`: `missing-capability`, `not-selected` or `aborted`. */
  readonly reason?: string;
  /** For `failed`: the redacted error text. */
  readonly error?: string;
  readonly durationMs: number;
}

/** The result of one `hail tick`. */
export interface TickReport {
  readonly tasks: readonly TickTaskReport[];
  /** True when no task failed. Skipped tasks do not count as failures. */
  readonly ok: boolean;
}

/** Dependencies and selection for {@link runTick}. */
export interface TickOptions {
  /** What this host offers; a task needing more is skipped, not failed. */
  readonly capabilities: ReadonlySet<JobNeed>;
  readonly clock: Clock;
  readonly log: Logger;
  /** Aborting stops before the next task and is passed to the running one. */
  readonly signal?: AbortSignal;
  /** Run only the tasks with these ids. Omitted means every task. */
  readonly only?: readonly string[];
}

/**
 * Runs scheduled work once, in the order given. An external timer (cron, a
 * scheduler, a function trigger) calls this; nothing here keeps a timer or
 * remembers a previous tick, so running late, twice or on several hosts at
 * once is safe as long as each task is idempotent, which the `TickTask`
 * contract requires.
 *
 * Invariants:
 * - One failing task never prevents the others from running.
 * - A task whose needs this host cannot meet is skipped and said so.
 * - Never rejects for a task failure; duplicate or unknown task ids are a
 *   programming error and throw before anything runs.
 */
export async function runTick(
  tasks: readonly TickTask[],
  options: TickOptions,
): Promise<TickReport> {
  const { clock, log } = options;
  const ids = new Set<string>();
  for (const task of tasks) {
    if (ids.has(task.id)) throw new Error(`duplicate tick task id "${task.id}"`);
    ids.add(task.id);
  }
  for (const id of options.only ?? []) {
    if (!ids.has(id)) throw new Error(`unknown tick task id "${id}"`);
  }

  const signal = options.signal ?? new AbortController().signal;
  const reports: TickTaskReport[] = [];
  const skip = (id: string, reason: string): void => {
    log.event("tick.skipped", { task: id, reason });
    reports.push({ id, status: "skipped", reason, durationMs: 0 });
  };

  for (const task of tasks) {
    if (options.only !== undefined && !options.only.includes(task.id)) {
      skip(task.id, "not-selected");
      continue;
    }
    if (signal.aborted) {
      skip(task.id, "aborted");
      continue;
    }
    if (!task.needs.every((need) => options.capabilities.has(need))) {
      skip(task.id, "missing-capability");
      continue;
    }

    const startedMs = clock.now().getTime();
    const taskLog = log.child({ task: task.id });
    try {
      const result = await task.run({ log: taskLog, clock, signal });
      const durationMs = clock.now().getTime() - startedMs;
      log.event("tick.done", {
        task: task.id,
        summary: result.summary,
        counts: result.counts,
        duration_ms: durationMs,
      });
      reports.push({
        id: task.id,
        status: "done",
        summary: result.summary,
        ...(result.counts === undefined ? {} : { counts: result.counts }),
        durationMs,
      });
    } catch (err) {
      const durationMs = clock.now().getTime() - startedMs;
      const error = errorText(err);
      log.event("tick.failed", { task: task.id, error, duration_ms: durationMs });
      reports.push({ id: task.id, status: "failed", error, durationMs });
    }
  }

  return { tasks: reports, ok: reports.every((report) => report.status !== "failed") };
}

/** Id of the task built by {@link reapStaleLeasesTask}. */
export const QUEUE_REAP_TASK_ID = "queue.reap";

/**
 * The tick task that puts jobs with a stale lease back in the queue. Reaping
 * is periodic, not only a start-up action, so work held by a worker that died
 * is recovered even when no worker ever restarts on that host. The old holder
 * cannot interfere afterwards: its lease no longer matches.
 */
export function reapStaleLeasesTask(store: Pick<JobStore, "reap">, staleSeconds: number): TickTask {
  return {
    id: QUEUE_REAP_TASK_ID,
    needs: [],
    async run({ log }) {
      const result = await store.reap(staleSeconds);
      for (const { jobId, kind } of result.retired ?? []) {
        log.event("job.retired", { job_id: jobId, kind });
      }
      const requeued = result.requeued.length;
      const superseded = result.superseded.length;
      return {
        summary: `reaped ${String(requeued + superseded)} stale job(s)`,
        counts: { requeued, superseded },
      };
    },
  };
}
