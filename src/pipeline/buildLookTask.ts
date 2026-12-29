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
  /** Building is off: only the pull requests that Hail opened are followed to their end. */
  readonly endsOnly?: boolean;
}

/** The same with its immutable id, under which its issues are stored. */
export interface KnownRepo extends BuildingRepo {
  readonly repoId: string;
}

/**
 * Asks the code host for the ids of the repositories, now: a repository that
 * was renamed keeps its issues, and another one that took its name gets none.
 * One that cannot be read is left out of this run and counted.
 */
export async function knownRepos(
  repos: readonly BuildingRepo[],
  idOf: (ref: RepoRef) => Promise<string | null>,
): Promise<{ readonly known: readonly KnownRepo[]; readonly unread: number }> {
  const known: KnownRepo[] = [];
  for (const repo of repos) {
    const repoId = await idOf(repo.ref).catch(() => null);
    if (repoId !== null) known.push({ ...repo, repoId });
  }
  return { known, unread: repos.length - known.length };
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
 * 1. one left in `planning`, or in `building` without a result, without a job, because its worker and its job are gone;
 * 2. one whose next try has come, whatever it waits for. A finished one has a
 *    next try only while a new label waits for the parts of its split, or for a fact,
 *    or its closed pull request may be opened again, or a word on the issue failed;
 * 3. one per repository that could be planned or built while the slot is free
 *    and the cap leaves room. One that is ready has its place in the cap already. That look finds out which issue is first. The one whose
 *    last look is longest ago is asked for, so that an issue that cannot
 *    start does not keep the others waiting.
 *
 * An issue with a look that is queued or runs is left out.
 */
export async function dueIssues(
  db: Pick<Db, "query">,
  repos: readonly KnownRepo[],
): Promise<DueIssue[]> {
  if (repos.length === 0) return [];
  const { rows } = await db.query<{ served: number; repo_id: string; issue: number }>(
    `WITH item AS (
       SELECT served.n AS served, served.most, i.forge, i.repo_id, i.issue, i.state, i.next_try_at,
              COALESCE(i.result->>'planDigest' = i.plan_digest, false) AS usable,
              i.held, i.accepted_comment_id,
              i.state = 'planning' OR (i.state = 'opening' AND i.next_try_at IS NULL)
                OR (i.state = 'building' AND i.result IS NULL) AS left_over,
              seen.last_look, COALESCE(seen.active, false) AS active
         FROM unnest($1::text[], $2::text[], $3::int[], $4::int[]) WITH ORDINALITY AS served (forge, repo_id, most, ends_only, n)
         JOIN build_item i ON i.forge = served.forge AND i.repo_id = served.repo_id
        CROSS JOIN LATERAL (
              SELECT max(j.finished_at) AS last_look,
                     bool_or(j.state IN ('queued', 'claimed')) AS active
                FROM job j
               WHERE j.kind = 'run.build-look'
                 AND j.thread_key = 'issue:' || i.forge || '@' || i.repo_id || '#' || i.issue::text) seen
        WHERE (i.state NOT IN ('stopped', 'done') OR i.next_try_at IS NOT NULL)
          AND (served.ends_only = 0 OR i.state IN ('opening', 'open')
               OR (i.state IN ('stopped', 'done') AND i.branch IS NOT NULL))
     ), room AS (
       SELECT forge, repo_id,
              min(most) - count(*) FILTER (WHERE state IN ('opening', 'open')) AS places,
              count(*) FILTER (WHERE state = 'ready' OR (state = 'building' AND usable)) AS ready
         FROM item
        GROUP BY forge, repo_id
       HAVING NOT bool_or(state = 'planning' OR (state = 'building' AND NOT usable))
          AND NOT bool_or(active)
     ), candidate AS (
       SELECT item.*, row_number() OVER (
                PARTITION BY forge, repo_id ORDER BY last_look NULLS FIRST, issue) AS place
         FROM item JOIN room USING (forge, repo_id)
        WHERE held IS NULL AND next_try_at IS NULL
          AND CASE WHEN state = 'ready' OR (state = 'building' AND usable) THEN places > 0
                   WHEN state = 'waiting' OR (state = 'question' AND accepted_comment_id IS NOT NULL)
                     THEN places - ready > 0
                   ELSE false END
     )
     SELECT served::int AS served, repo_id, issue FROM (
       SELECT served, repo_id, issue, last_look, 0 AS class FROM item
        WHERE NOT active AND left_over
        UNION ALL
       SELECT served, repo_id, issue, last_look, 1 FROM item
        WHERE NOT active AND NOT left_over AND next_try_at <= now()
        UNION ALL
       SELECT c.served, c.repo_id, c.issue, c.last_look, 2 FROM candidate c
        WHERE c.place = 1
     ) due
     ORDER BY class, last_look NULLS FIRST, served, repo_id, issue
     LIMIT $5`,
    [
      repos.map(({ ref }) => ref.forgeId),
      repos.map(({ repoId }) => repoId),
      repos.map(({ maxOpenPrs }) => maxOpenPrs),
      repos.map(({ endsOnly }) => (endsOnly === true ? 1 : 0)),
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
  due(): Promise<{ readonly issues: readonly DueIssue[]; readonly unread: number }>;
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
      const { issues, unread } = await deps.due();
      for (const { repo, repoId, issue } of issues) {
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
      return {
        summary: `${String(queued)} look(s) at an issue that waits`,
        counts: { queued, failed: unread },
      };
    },
  };
}
