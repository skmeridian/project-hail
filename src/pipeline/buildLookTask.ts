import type { Db } from "../core/db.js";
import type { JobStore, TickTask } from "../core/types.js";
import type { RepoRef } from "../forge/types.js";
import { buildLookJob } from "./handlers/buildLook.js";

/** Id of the task built by {@link createBuildLookTask}. */
export const BUILD_LOOK_TASK_ID = "build.look";
/** How often a worker does it. */
export const BUILD_LOOK_EVERY_MS = 5 * 60_000;
/** Most looks one run asks for; the rest waits for the next run. */
export const BUILD_LOOKS_PER_RUN = 50;

/** A repository that builds, with its cap on pull requests by Hail. */
export interface BuildingRepo {
  readonly ref: RepoRef;
  readonly maxOpenPrs: number;
}

/** An issue to look at, under the name its repository has in the settings. */
export interface DueIssue {
  readonly repo: RepoRef;
  readonly repoId: string;
  readonly issue: number;
}

/**
 * The issues of the given repositories that nothing else would look at again:
 *
 * 1. one left in `planning` without a job, because its worker and its job are gone;
 * 2. one whose next try has come, whatever it waits for. A finished one has a
 *    next try only while a new label waits for the parts of its split, or for a fact;
 * 3. one per repository that could be planned while the slot is free and the
 *    cap leaves room. That look finds out which issue is first. The one whose
 *    last look is longest ago is asked for, so that an issue that cannot
 *    start does not keep the others waiting.
 *
 * An issue with a look that is queued or runs is left out. Rows are matched by
 * the name of the repository; the look checks that it still has the stored id.
 */
export async function dueIssues(
  db: Pick<Db, "query">,
  repos: readonly BuildingRepo[],
): Promise<DueIssue[]> {
  if (repos.length === 0) return [];
  const { rows } = await db.query<{ served: number; repo_id: string; issue: number }>(
    `WITH item AS (
       SELECT served.n AS served, served.most, i.forge, i.repo_id, i.issue, i.state, i.next_try_at,
              i.held, i.accepted_comment_id, seen.last_look, COALESCE(seen.active, false) AS active
         FROM unnest($1::text[], $2::text[], $3::int[]) WITH ORDINALITY AS served (forge, repo, most, n)
         JOIN build_item i ON i.forge = served.forge AND lower(i.repo) = lower(served.repo)
        CROSS JOIN LATERAL (
              SELECT max(j.finished_at) AS last_look,
                     bool_or(j.state IN ('queued', 'claimed')) AS active
                FROM job j
               WHERE j.kind = 'run.build-look'
                 AND j.thread_key = 'issue:' || i.forge || '@' || i.repo_id || '#' || i.issue::text) seen
        WHERE i.state NOT IN ('stopped', 'done') OR i.next_try_at IS NOT NULL
     ), candidate AS (
       SELECT item.*, row_number() OVER (
                PARTITION BY forge, repo_id ORDER BY last_look NULLS FIRST, issue) AS place
         FROM item
        WHERE (state = 'waiting' OR (state = 'question' AND accepted_comment_id IS NOT NULL))
          AND held IS NULL AND next_try_at IS NULL
     ), room AS (
       SELECT forge, repo_id FROM item
        GROUP BY forge, repo_id
       HAVING NOT bool_or(state = 'planning')
          AND NOT bool_or(active)
          AND count(*) FILTER (WHERE state IN ('ready', 'building', 'opening', 'open')) < min(most)
     )
     SELECT served::int AS served, repo_id, issue FROM (
       SELECT served, repo_id, issue, last_look, 0 AS class FROM item
        WHERE NOT active AND state = 'planning'
        UNION ALL
       SELECT served, repo_id, issue, last_look, 1 FROM item
        WHERE NOT active AND state <> 'planning' AND next_try_at <= now()
        UNION ALL
       SELECT c.served, c.repo_id, c.issue, c.last_look, 2 FROM candidate c
         JOIN room USING (forge, repo_id)
        WHERE c.place = 1
     ) due
     ORDER BY class, last_look NULLS FIRST, served, repo_id, issue
     LIMIT $4`,
    [
      repos.map(({ ref }) => ref.forgeId),
      repos.map(({ ref }) => ref.slug),
      repos.map(({ maxOpenPrs }) => maxOpenPrs),
      BUILD_LOOKS_PER_RUN,
    ],
  );
  return rows.flatMap(({ served, repo_id, issue }) => {
    const repo = repos[served - 1]?.ref;
    return repo === undefined ? [] : [{ repo, repoId: repo_id, issue }];
  });
}

/** What {@link createBuildLookTask} is built from. */
export interface BuildLookTaskDeps {
  /** See {@link dueIssues}. */
  due(): Promise<readonly DueIssue[]>;
  readonly jobs: Pick<JobStore, "ingest">;
  readonly defaultForgeId: string;
}

/**
 * The regular look at issues that wait for a time, for a free place, or for a
 * worker that is gone.
 *
 * Invariant: idempotent. At most one look of an issue is queued, and the job
 * reads everything fresh and decides. It ingests like a poll and needs no
 * ownership lease; the job checks that.
 */
export function createBuildLookTask(deps: BuildLookTaskDeps): TickTask {
  return {
    id: BUILD_LOOK_TASK_ID,
    needs: [],
    run: async ({ clock, signal }) => {
      let queued = 0;
      for (const { repo, repoId, issue } of await deps.due()) {
        if (signal.aborted) break;
        const job = buildLookJob(repo, repoId, issue, deps.defaultForgeId);
        const local = `tick:${job.dedupeKey}:${encodeURIComponent(clock.now().toISOString())}`;
        await deps.jobs.ingest(
          {
            deliveryId: repo.forgeId === deps.defaultForgeId ? local : `${repo.forgeId}:${local}`,
            ...{ forgeId: repo.forgeId, event: "tick", action: BUILD_LOOK_TASK_ID },
            ...{ repo: repo.slug, payload: {} },
          },
          [job],
        );
        queued += 1;
      }
      return { summary: `${String(queued)} look(s) at an issue that waits`, counts: { queued } };
    },
  };
}
