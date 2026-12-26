import type { Db } from "../../core/db.js";
import type { JobStore, TickContext, TickResult, TickTask } from "../../core/types.js";
import {
  RateLimited,
  deliveryOf,
  isHostError,
  jobOf,
  prRefFromThreadKey,
} from "../../forge/types.js";
import type { PrRef, PullRequest, RepoRef } from "../../forge/types.js";
import { pollEvent } from "./events.js";

/** Id of the task built by {@link createUnseenTask}. */
export const UNSEEN_TASK_ID = "threads.unseen";
/** How long nothing may have touched an open pull request before the code host is asked about it. */
export const UNSEEN_AFTER_SECONDS = 24 * 60 * 60;
/** Most pull requests one run asks about; the rest waits for the next run. */
export const UNSEEN_PER_RUN = 20;

/** An open pull request to ask about. */
export interface UnseenThread {
  readonly threadKey: string;
  /** The code host's immutable repository id, or null when none is recorded. */
  readonly repoId: string | null;
  /** When it was taken: the moment this question counts from. */
  readonly at: Date;
}

/**
 * Takes the open pull request of the given repositories that was untouched
 * for longest, or null when none is due.
 *
 * Invariant: taking it records the time, in the same statement and under a
 * row lock. Of several hosts one gets it, and it is not due again for
 * `afterSeconds`, whatever comes of the question.
 */
export async function takeUnseen(
  db: Pick<Db, "query">,
  repos: readonly RepoRef[],
  defaultForgeId: string,
  afterSeconds: number,
): Promise<UnseenThread | null> {
  const result = await db.query<{ thread_key: string; repo_id: string | null; checked_at: Date }>(
    `UPDATE thread SET checked_at = now()
      WHERE thread_key = (
        SELECT t.thread_key
          FROM thread t JOIN unnest($1::text[], $2::text[]) AS served (forge, repo)
            ON t.forge = served.forge AND lower(t.repo) = lower(served.repo)
         WHERE t.closed_at IS NULL
           AND GREATEST(t.updated_at, t.checked_at) < now() - make_interval(secs => $3)
         ORDER BY GREATEST(t.updated_at, t.checked_at), t.thread_key
         LIMIT 1 FOR UPDATE OF t SKIP LOCKED)
      RETURNING thread_key, repo_id, checked_at`,
    [
      repos.map(({ forgeId }) => (forgeId === defaultForgeId ? "" : forgeId)),
      repos.map(({ slug }) => slug),
      afterSeconds,
    ],
  );
  const row = result.rows[0];
  return row === undefined
    ? null
    : { threadKey: row.thread_key, repoId: row.repo_id, at: row.checked_at };
}

/** What the task is built from. */
export interface UnseenDeps {
  /** The served repositories. */
  readonly repos: readonly RepoRef[];
  /** See {@link takeUnseen}. */
  take(repos: readonly RepoRef[]): Promise<UnseenThread | null>;
  getPr(pr: PrRef): Promise<PullRequest>;
  /** The immutable id of the repository that has the name now; null where the adapter cannot read one. */
  stableId(repo: RepoRef): Promise<string | null>;
  readonly jobs: Pick<JobStore, "ingest">;
  readonly defaultForgeId: string;
}

/**
 * Finds pull requests that were closed or merged without Hail noticing: it
 * was not running, or the event was lost. Without this their rows would stay
 * for good, because retention waits for the closing.
 *
 * Invariants:
 * - It reads the code host and queues the same `pr.closed` job a webhook or a
 *   poll would. The router reads the pull request again and acts; nothing is
 *   decided here, so no ownership lease is needed.
 * - Only a pull request that was read as closed or merged counts. One that is
 *   gone or cannot be read, or whose repository name now belongs to another
 *   repository, changes nothing.
 * - It is bounded ({@link UNSEEN_PER_RUN}), and stops at a rate limit.
 */
export function createUnseenTask(deps: UnseenDeps): TickTask {
  return {
    id: UNSEEN_TASK_ID,
    needs: [],
    async run({ log, signal }: TickContext): Promise<TickResult> {
      const counts = { asked: 0, closed: 0, unknown: 0 };
      const limited = new Set<string>();
      const ids = new Map<string, string | null>();
      const idOf = async (repo: RepoRef): Promise<string | null> => {
        const key = `${repo.forgeId}:${repo.slug}`;
        const known = ids.get(key);
        if (known !== undefined) return known;
        const id = await deps.stableId(repo);
        ids.set(key, id);
        return id;
      };
      while (counts.asked < UNSEEN_PER_RUN && !signal.aborted) {
        const repos = deps.repos.filter(({ forgeId }) => !limited.has(forgeId));
        const thread = repos.length === 0 ? null : await deps.take(repos);
        if (thread === null) break;
        counts.asked += 1;
        const { threadKey } = thread;
        const ref = prRefFromThreadKey(threadKey, deps.defaultForgeId);
        try {
          if (ref === null) throw new Error("not a thread key");
          const now = await idOf(ref.repo);
          if (thread.repoId !== null && now !== null && now !== thread.repoId) {
            counts.unknown += 1;
            log.event("threads.unseen-unknown", { thread_key: threadKey, reason: "renamed" });
            continue;
          }
          const pr = await deps.getPr(ref);
          if (pr.state === "open") continue;
          // The pin is this question, not the closing: an event that was recorded and then lost must not stop this one.
          const event = pollEvent(ref, deps.defaultForgeId, {
            kind: "pr.closed",
            action: "closed",
            pin: `unseen:${thread.at.toISOString()}`,
            payload: {
              headSha: pr.headSha,
              headBranch: pr.headBranch,
              baseBranch: pr.baseBranch,
              merged: pr.state === "merged",
            },
          });
          if (event === null) continue;
          await deps.jobs.ingest(deliveryOf(event), [jobOf(event)]);
          counts.closed += 1;
          log.event("threads.unseen-closed", { thread_key: threadKey, state: pr.state });
        } catch (err) {
          // Only what the code host answered is about this one pull request; a database error ends the task.
          if (ref !== null && !isHostError(err)) throw err;
          if (ref !== null && err instanceof RateLimited) limited.add(ref.repo.forgeId);
          counts.unknown += 1;
          const reason = isHostError(err) ? err.kind : "bad-key";
          log.event("threads.unseen-unknown", { thread_key: threadKey, reason });
        }
      }
      return {
        summary: `asked about ${String(counts.asked)} pull request(s), ${String(counts.closed)} closed`,
        counts,
      };
    },
  };
}
