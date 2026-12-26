import type { OwnershipDecision } from "../../core/ownership.js";
import type { ClaimedJob, ClassifiedError, Logger, Outcome } from "../../core/types.js";
import type { OwnershipFence } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import { prRefFromThreadKey, repoRefFromKey } from "../../forge/types.js";

/**
 * "Not now" for a job whose repository this instance does not hold at the
 * moment. Classified `paused`, so the job runner puts the job back in the
 * queue without spending an attempt and without a notice.
 */
export class NotOwnedNowError extends Error implements ClassifiedError {
  readonly retryClass = "paused" as const;
  constructor(
    reason: string,
    readonly retryAt: Date,
  ) {
    super(`the repository is not held by this instance right now (${reason})`);
    this.name = "NotOwnedNowError";
  }
}

/** What {@link ownedOrNotNow} is built from. */
export interface OwnedJobsDeps {
  readonly defaultForgeId: string;
  /** The ownership decision for a repository, read now. May throw. */
  readonly decide: (repo: RepoRef) => Promise<OwnershipDecision>;
  /**
   * Told the lease a job is about to run under, before its handler starts. When it
   * rejects, the job goes back to the queue.
   */
  readonly onOwned?: (
    claimed: ClaimedJob,
    repo: RepoRef,
    lease: Pick<OwnershipFence, "epoch" | "share">,
  ) => Promise<void>;
  /** When a job that is not ours right now becomes claimable again. */
  readonly retryAt: () => Date;
  /**
   * Asked for a job of a repository this instance holds, before its handler starts. What it
   * throws goes to the job runner as it is, so it can put the job back for a while.
   */
  readonly beforeStart?: (job: ClaimedJob["job"]) => Promise<void>;
  readonly log: Logger;
}

/**
 * The check the worker makes on every claimed job before its handler runs.
 *
 * Invariant: a job about a repository this instance is configured to serve
 * but does not hold right now is never consumed. The lease held by another
 * instance, a lease nobody holds, a lease that could not be read and a
 * failed read all put the job back in the queue with its attempt refunded
 * (`ownership.not-now`); the instance that does hold the repository, or this
 * one after it has taken the lease, runs it later. Only a repository this
 * configuration does not list or has switched off goes on to the handler,
 * which ends the job as ignored: nobody here will ever do that work.
 *
 * An event about a whole repository (a check at a commit, a push) is held to
 * the same rule. A job that names neither goes on.
 */
export function ownedOrNotNow(
  deps: OwnedJobsDeps,
): (claimed: ClaimedJob) => Promise<Outcome | null> {
  return async (claimed) => {
    const { job } = claimed;
    const repo =
      prRefFromThreadKey(job.threadKey, deps.defaultForgeId)?.repo ??
      repoRefFromKey(job.threadKey, deps.defaultForgeId);
    if (repo === null) return null;
    let reason: string | null;
    try {
      const decision = await deps.decide(repo);
      if (decision.allowed) {
        await deps.onOwned?.(claimed, repo, decision);
        reason = null;
      } else {
        if (decision.reason === "not-listed" || decision.reason === "off") return null;
        reason = decision.reason;
      }
    } catch {
      reason = "ownership-unreadable";
    }
    if (reason === null) {
      await deps.beforeStart?.(job);
      return null;
    }
    deps.log.event("ownership.not-now", { job_id: job.id, kind: job.kind, reason });
    throw new NotOwnedNowError(reason, deps.retryAt());
  };
}
