import type { Db } from "./db.js";
import { errorText } from "./retry.js";
import { runTick } from "./tick.js";
import type { TickOptions } from "./tick.js";
import type { Clock, TickTask, TimerHandle } from "./types.js";

/** Scheduled work and how often it is due. */
export interface ScheduledTask {
  readonly task: TickTask;
  readonly everyMs: number;
}

/** How often a running worker asks the database whether something is due. */
export const ASK_EVERY_MS = 60_000;

/** Who may begin which scheduled work now. */
export interface TickSchedule {
  /** True for the one caller that is to begin the task now. It is then not due again for `everyMs`. */
  take(taskId: string, everyMs: number): Promise<boolean>;
  /** Says that the tasks begin now, although nobody asked whether they were due. */
  record(taskIds: readonly string[]): Promise<void>;
}

/**
 * The schedule in Postgres. Requires `migrations/181_scheduled_task.sql`.
 *
 * Invariants:
 * - `take` is one statement on the database's clock. Of any number of workers
 *   that ask at once, one gets the task.
 * - The time is written when the work begins. A worker that dies on the way
 *   delays the work until it is due again; it never blocks it.
 * - It saves work, it is not a lock: a task that takes longer than its
 *   interval can overlap with the next one. Every task is idempotent.
 */
export class PgTickSchedule implements TickSchedule {
  constructor(
    private readonly db: Pick<Db, "query">,
    private readonly scope: string,
  ) {}

  async take(taskId: string, everyMs: number): Promise<boolean> {
    const { rows } = await this.db.query(
      `INSERT INTO scheduled_task AS known (task, scope, started_at) VALUES ($1, $2, now())
       ON CONFLICT (task, scope) DO UPDATE SET started_at = now()
         WHERE known.started_at <= now() - make_interval(secs => $3)
       RETURNING task`,
      [taskId, this.scope, everyMs / 1000],
    );
    return rows.length > 0;
  }

  async record(taskIds: readonly string[]): Promise<void> {
    await this.db.query(
      `INSERT INTO scheduled_task (task, scope, started_at)
       SELECT id, $2, now() FROM (SELECT DISTINCT unnest($1::text[]) AS id) AS ids ORDER BY id
       ON CONFLICT (task, scope) DO UPDATE SET started_at = now()`,
      [taskIds, this.scope],
    );
  }
}

/**
 * Runs the tasks that are due, one after the other. Never rejects: a task
 * that fails is logged as `tick.failed` and comes again when it is next due,
 * and a schedule that cannot be read ends this round (`tick.not-scheduled`).
 *
 * With `evenIfNotDue` every task runs, and counts as begun now.
 */
export async function runDueTasks(
  tasks: readonly ScheduledTask[],
  schedule: TickSchedule,
  options: TickOptions & { readonly signal: AbortSignal; readonly evenIfNotDue?: boolean },
): Promise<void> {
  for (const { task, everyMs } of tasks) {
    if (options.signal.aborted) return;
    try {
      if (options.evenIfNotDue === true) await schedule.record([task.id]);
      else if (!(await schedule.take(task.id, everyMs))) continue;
      await runTick([task], options);
    } catch (error) {
      options.log.event("tick.not-scheduled", { task: task.id, error: errorText(error) });
      return;
    }
  }
}

/** The due work of a long-running process. */
export interface DueWork {
  /** Asks what runs now to end at its next step, and waits for it. Nothing begins afterwards. */
  stop(): Promise<void>;
}

/**
 * Runs `round` now, and again a minute after each round has ended.
 *
 * Invariant: the timer only asks. What is due stands in the database, so a
 * process that dies takes no schedule with it, and ten workers do the work
 * once.
 */
export function startDueWork(
  clock: Pick<Clock, "setTimer">,
  round: (signal: AbortSignal) => Promise<void>,
): DueWork {
  const stopping = new AbortController();
  let timer: TimerHandle | undefined;
  let running: Promise<void> = Promise.resolve();
  const begin = (): void => {
    running = round(stopping.signal)
      .catch(() => undefined)
      .then(() => {
        if (!stopping.signal.aborted) timer = clock.setTimer(begin, ASK_EVERY_MS);
      });
  };
  begin();
  return {
    async stop() {
      stopping.abort();
      timer?.cancel();
      await running;
    },
  };
}
