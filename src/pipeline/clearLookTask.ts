import type { Db } from "../core/db.js";
import type { JobStore, TickTask } from "../core/types.js";
import { prRefFromThreadKey } from "../forge/types.js";
import type { RepoRef } from "../forge/types.js";

import { SHADOW_EFFECT_FLAG } from "../forge/writeGuard.js";
import { REVIEW_CHECK_EFFECT } from "./handlers/reviewCheck.js";

/** Id of the task built by {@link createClearLookTask}. */
export const CLEAR_LOOK_TASK_ID = "checks.clear";
/** How often a worker does it. */
export const CLEAR_LOOK_EVERY_MS = 10 * 60_000;
/** Most looks one run asks for; the rest waits for the next run. */
export const CLEAR_LOOKS_PER_RUN = 50;

/** How long after a failed merge test was left to a person the look still makes up for a lost notice. */
const TELL_FOR_MS = 60 * 60_000;

/**
 * The open, opted-in pull requests of the given repositories where the last
 * thing Hail is known to have said in its check for another merger
 * (`checks.publish.clear`) at the present head is that nothing holds them back, or that a failed merge
 * test is being fixed. The one whose last look is longest ago comes first. One
 * with a look that is queued or runs is left out.
 *
 * One where a person was told about such a failure is looked at for an hour
 * more ({@link TELL_FOR_MS}): the notice may have been lost with its job.
 *
 * A write that was begun and never confirmed does not count: it may not have
 * arrived, and the look reads the code host and corrects either case.
 */
export async function clearToMerge(
  db: Pick<Db, "query">,
  repos: readonly RepoRef[],
  defaultForgeId: string,
): Promise<string[]> {
  if (repos.length === 0) return [];
  const { rows } = await db.query<{ thread_key: string }>(
    `SELECT t.thread_key
       FROM thread t
       JOIN unnest($1::text[], $2::text[]) AS served (forge, repo)
         ON t.forge = served.forge AND lower(t.repo) = lower(served.repo)
      CROSS JOIN LATERAL (
              SELECT e.key, e.updated_at FROM effect e
               WHERE e.thread_key = t.thread_key AND e.kind = $3 AND e.head = t.head_sha
                 AND e.key LIKE t.head_sha || ':clear:%'
                 AND e.state = 'confirmed' AND COALESCE(e.detail->>$5, '') <> 'true'
               ORDER BY e.updated_at DESC, e.key DESC
               LIMIT 1) said
      WHERE t.closed_at IS NULL
        AND (said.key LIKE t.head_sha || ':clear:clear:%' OR said.key LIKE t.head_sha || ':clear:fixing:%'
             OR (said.key LIKE t.head_sha || ':clear:merge-test:%'
                 AND said.updated_at > now() - make_interval(secs => $6)))
        AND EXISTS (SELECT 1 FROM opt_in o WHERE o.thread_key = t.thread_key AND NOT o.shadow)
        AND NOT EXISTS (SELECT 1 FROM job j
                         WHERE j.thread_key = t.thread_key AND j.kind = 'run.review-check'
                           AND j.state IN ('queued', 'claimed'))
      ORDER BY (SELECT max(j.finished_at) FROM job j
                 WHERE j.thread_key = t.thread_key AND j.kind = 'run.review-check') NULLS FIRST,
               t.thread_key
      LIMIT $4`,
    [
      repos.map(({ forgeId }) => (forgeId === defaultForgeId ? "" : forgeId)),
      repos.map(({ slug }) => slug),
      REVIEW_CHECK_EFFECT,
      CLEAR_LOOKS_PER_RUN,
      SHADOW_EFFECT_FLAG,
      TELL_FOR_MS / 1000,
    ],
  );
  return rows.map(({ thread_key }) => thread_key);
}

/** What {@link createClearLookTask} is built from. */
export interface ClearLookDeps {
  /** See {@link clearToMerge}. */
  due(): Promise<readonly string[]>;
  readonly jobs: Pick<JobStore, "ingest">;
  readonly defaultForgeId: string;
}

/**
 * The regular look at pull requests that another merger may merge at any time.
 * What the gate waits for does not matter to it: the check stands meanwhile,
 * and the base branch moves on.
 *
 * Invariant: idempotent. At most one look of a pull request is queued, and a
 * look only corrects the check and starts the conflict step once. It ingests
 * like a poll and needs no ownership lease; the job checks the lease and reads
 * everything fresh.
 */
export function createClearLookTask(deps: ClearLookDeps): TickTask {
  return {
    id: CLEAR_LOOK_TASK_ID,
    needs: [],
    run: async ({ clock, signal }) => {
      let queued = 0;
      for (const threadKey of await deps.due()) {
        const pr = prRefFromThreadKey(threadKey, deps.defaultForgeId);
        if (signal.aborted) break;
        if (pr === null) continue;
        const { forgeId, slug } = pr.repo;
        const kind = "run.review-check";
        const dedupeKey = `${threadKey}:${kind}`;
        const local = `tick:${dedupeKey}:${encodeURIComponent(clock.now().toISOString())}`;
        await deps.jobs.ingest(
          {
            deliveryId: forgeId === deps.defaultForgeId ? local : `${forgeId}:${local}`,
            ...{ forgeId, event: "tick", action: CLEAR_LOOK_TASK_ID, repo: slug, payload: {} },
          },
          [{ kind, threadKey, dedupeKey, payload: { forgeId, repo: slug, pr: pr.number } }],
        );
        queued += 1;
      }
      return {
        summary: `${String(queued)} look(s) at a check that says clear`,
        counts: { queued },
      };
    },
  };
}
