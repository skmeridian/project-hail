import type { Db } from "../core/db.js";
import type { JobStore, TickTask } from "../core/types.js";
import { prRefFromThreadKey } from "../forge/types.js";
import type { RepoRef } from "../forge/types.js";

import { HOLD_REMINDER_EFFECT } from "./handlers/holdReminder.js";
import { HOLD_REMINDER } from "./notices.js";

/** Id of the task built by {@link createHoldReminderTask}. */
export const HOLD_REMINDER_TASK_ID = "holds.remind";
/** Most reminders one run asks for; the rest waits for the next run. */
export const REMINDERS_PER_RUN = 50;

/** A hold that is old enough for its reminder. */
export interface DueReminder {
  readonly threadKey: string;
  /** The id of the hold. */
  readonly hold: string;
}

/**
 * The holds by comment that are older than `afterSeconds` and that nobody was
 * reminded of, on open pull requests of the given repositories, oldest first.
 *
 * Invariants:
 * - Only while an opt-in is on record. The job reads consent itself.
 * - Holds of the description are left out: they stand in plain sight. So is
 *   an `off`: after one Hail writes nothing more.
 */
export async function dueReminders(
  db: Pick<Db, "query">,
  repos: readonly RepoRef[],
  defaultForgeId: string,
  afterSeconds: number,
): Promise<DueReminder[]> {
  const { rows } = await db.query<{ thread_key: string; id: string }>(
    `SELECT h.thread_key, h.id
       FROM hold h
       JOIN thread t ON t.thread_key = h.thread_key AND t.closed_at IS NULL
       JOIN unnest($1::text[], $2::text[]) AS served (forge, repo)
         ON t.forge = served.forge AND lower(t.repo) = lower(served.repo)
      WHERE h.lifted_at IS NULL AND h.id LIKE 'comment:%'
        AND h.placed_at < now() - make_interval(secs => $3)
        AND EXISTS (SELECT 1 FROM opt_in o WHERE o.thread_key = h.thread_key)
        AND NOT EXISTS (SELECT 1 FROM effect r
                         WHERE r.thread_key = h.thread_key AND r.kind = $4 AND r.key = h.id)
      ORDER BY h.placed_at, h.thread_key, h.id
      LIMIT $5`,
    [
      repos.map(({ forgeId }) => (forgeId === defaultForgeId ? "" : forgeId)),
      repos.map(({ slug }) => slug),
      afterSeconds,
      HOLD_REMINDER_EFFECT,
      REMINDERS_PER_RUN,
    ],
  );
  return rows.map(({ thread_key: threadKey, id }) => ({ threadKey, hold: id }));
}

/** What {@link createHoldReminderTask} is built from. */
export interface HoldReminderDeps {
  /** See {@link dueReminders}. */
  due(): Promise<readonly DueReminder[]>;
  readonly jobs: Pick<JobStore, "ingest">;
  readonly defaultForgeId: string;
}

/**
 * The scheduled look for holds that were forgotten: it queues one reminder
 * for each.
 *
 * Invariant: idempotent. The dedupe key is the hold's, and the job posts at
 * most once, so runs that come twice or on several hosts remind once. It
 * ingests like a poll and needs no ownership lease; the job checks the lease
 * and reads everything fresh.
 */
export function createHoldReminderTask(deps: HoldReminderDeps): TickTask {
  return {
    id: HOLD_REMINDER_TASK_ID,
    needs: [],
    run: async ({ clock, signal }) => {
      let queued = 0;
      for (const { threadKey, hold } of await deps.due()) {
        const pr = prRefFromThreadKey(threadKey, deps.defaultForgeId);
        if (signal.aborted) break;
        if (pr === null) continue;
        const { forgeId, slug } = pr.repo;
        const dedupeKey = `${threadKey}:run.notice:${HOLD_REMINDER}:${hold}`;
        const local = `tick:${dedupeKey}:${encodeURIComponent(clock.now().toISOString())}`;
        const payload = { forgeId, repo: slug, pr: pr.number, notice: HOLD_REMINDER, hold };
        await deps.jobs.ingest(
          {
            deliveryId: forgeId === deps.defaultForgeId ? local : `${forgeId}:${local}`,
            ...{ forgeId, event: "tick", action: HOLD_REMINDER, repo: slug, payload: {} },
          },
          [{ kind: "run.notice", threadKey, dedupeKey, payload }],
        );
        queued += 1;
      }
      return { summary: `${String(queued)} reminder(s) of a hold`, counts: { queued } };
    },
  };
}
