import type { JobStore, TickTask } from "../core/types.js";
import { repoKeyFor } from "../forge/types.js";
import type { RepoRef } from "../forge/types.js";

/** Id of the task built by {@link createReconcileTask}. */
export const RECONCILE_TASK_ID = "reconcile.enqueue";

/** What {@link createReconcileTask} is built from. */
export interface ReconcileTaskDeps {
  /** The served repositories. */
  readonly repos: readonly RepoRef[];
  readonly jobs: Pick<JobStore, "ingest">;
  readonly defaultForgeId: string;
}

/**
 * The scheduled task that queues one `reconcile.repo` job per repository.
 *
 * Invariant: idempotent. The dedupe key is the repository's, so runs that
 * come twice or on several hosts leave one queued job. It ingests like a
 * poll, so it needs no ownership lease: the job itself checks the lease and
 * reads everything fresh.
 */
export function createReconcileTask({ repos, jobs, defaultForgeId }: ReconcileTaskDeps): TickTask {
  return {
    id: RECONCILE_TASK_ID,
    needs: [],
    run: async ({ clock, signal }) => {
      let queued = 0;
      for (const repo of repos) {
        if (signal.aborted) break;
        const kind = "reconcile.repo";
        const threadKey = repoKeyFor(repo, defaultForgeId);
        const dedupeKey = `${threadKey}:${kind}`;
        const local = `tick:${dedupeKey}:${encodeURIComponent(clock.now().toISOString())}`;
        await jobs.ingest(
          {
            deliveryId: repo.forgeId === defaultForgeId ? local : `${repo.forgeId}:${local}`,
            forgeId: repo.forgeId,
            ...{ event: "tick", action: kind, repo: repo.slug, payload: {} },
          },
          [{ kind, threadKey, dedupeKey, payload: {} }],
        );
        queued += 1;
      }
      return { summary: `${String(queued)} repositories to reconcile`, counts: { queued } };
    },
  };
}
