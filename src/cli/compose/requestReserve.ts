import type { HailConfig } from "../../config/types.js";
import type { Job, JobKind, Logger } from "../../core/types.js";
import { RateLimited } from "../../forge/types.js";
import type { ForgeRegistry, RateBudget, RepoRef } from "../../forge/types.js";
import { repoOfJob } from "../../pipeline/jobRepo.js";

/**
 * The jobs that start something new and expensive. All others finish what was
 * begun: post a result, hold, ask the gate, merge, clean up.
 *
 * Invariant: a kind that is not listed goes on. A forgotten one costs
 * requests; it never keeps a hold, a notice or a merge from happening.
 */
const STARTS_WORK: ReadonlySet<JobKind> = new Set<JobKind>([
  "run.internal-review",
  "run.external-review",
  "run.external-agent",
  "run.fixer",
  "run.build-look",
]);

/** Part of the limit that is kept where the configured number is smaller. */
const RESERVED_SHARE = 0.05;
/** Never more than this part, or a small limit would let nothing start. */
const MOST_RESERVED = 0.5;

/** How many requests of an hourly limit are kept for finishing what was begun. Pure. */
export function reserveOf(limit: number, minRemaining: number): number {
  return Math.min(limit * MOST_RESERVED, Math.max(minRemaining, limit * RESERVED_SHARE));
}

/** Holds new work back while few requests are left. */
export interface RequestReserve {
  /** @throws {RateLimited} until the reset, when the job starts new work and the reserve is reached. */
  readonly beforeJob: (job: Pick<Job, "kind" | "threadKey" | "payload">) => Promise<void>;
  /** The same for a poll of one repository. @throws {RateLimited} */
  readonly beforePoll: (repo: RepoRef) => Promise<void>;
}

/**
 * Keeps the last requests of an account for finishing what was begun
 * (`forges.*.pacing.min_remaining`).
 *
 * It asks the code host what is left, so it also knows what other processes
 * and programs of the account used. GitHub does not count that question.
 *
 * Invariants:
 * - `RateLimited` means "not now": the job goes back to the queue without
 *   spending an attempt and without a notice.
 * - What is left is not always known. Then the work starts, and the code host
 *   itself refuses when nothing is left.
 */
export function requestReserve(
  config: Pick<HailConfig, "forges">,
  forges: ForgeRegistry,
  log: Logger,
): RequestReserve {
  /** The windows a warning was given for: one for each, not one for each job. */
  const warned = new Map<string, number>();
  const hold = async (repo: RepoRef): Promise<void> => {
    const minimum = config.forges[repo.forgeId]?.pacing.min_remaining;
    if (minimum === undefined) return;
    const budgets = await forges
      .get(repo.forgeId)
      .identity.rateBudget(repo)
      .catch((error: unknown): RateBudget[] => {
        if (error instanceof RateLimited) throw error;
        return [];
      });
    const low = budgets
      .filter(({ bucket }) => bucket === "core" || bucket === "graphql")
      .filter(({ limit, remaining }) => remaining < reserveOf(limit, minimum))
      .sort((a, b) => b.resetAt.getTime() - a.resetAt.getTime())[0];
    if (low === undefined) return;
    const { bucket, limit, remaining, resetAt } = low;
    // An App has a limit for each owner of repositories.
    const window = `${repo.forgeId} ${repo.slug.split("/")[0] ?? ""} ${bucket}`;
    if (warned.get(window) !== resetAt.getTime()) {
      warned.set(window, resetAt.getTime());
      const reserve = Math.ceil(reserveOf(limit, minimum));
      const fields = { forge: repo.forgeId, bucket, limit, remaining, reserve, until: resetAt };
      log.event("forge.budget-low.warn", fields);
    }
    throw new RateLimited(
      "few requests are left; new work waits for the reset",
      "primary",
      resetAt,
    );
  };
  return {
    beforePoll: hold,
    beforeJob: async (job) => {
      if (!STARTS_WORK.has(job.kind)) return;
      const repo = repoOfJob(job, forges.defaultForgeId);
      if (repo !== null) await hold(repo);
    },
  };
}
