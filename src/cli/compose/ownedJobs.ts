import type { OwnershipDecision } from "../../core/ownership.js";
import { REPOSITORY_NOT_LISTED, RepositoryNotListedError } from "../../core/types.js";
import type { ClaimedJob, ClassifiedError, Job, Logger, Outcome } from "../../core/types.js";
import type { OwnershipFence } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import { repoOfJob } from "../../pipeline/jobRepo.js";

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
  /** The ownership decision for a repository and the job about it, read now. May throw. */
  readonly decide: (repo: RepoRef, job: Job) => Promise<OwnershipDecision>;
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
  readonly now: () => Date;
  readonly log: Logger;
}

/** How often a job of a dropped repository is looked at again. */
const DROPPED_LOOK_MS = 5 * 60 * 1000;

/** How long such a job waits for its repository, from the first job this worker met. */
const DROPPED_WAIT_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * The check the worker makes on every claimed job before its handler runs.
 *
 * Invariant: a job about a repository this instance is configured to serve
 * but does not hold right now is never consumed. The lease held by another
 * instance, a lease nobody holds, a lease that could not be read and a
 * failed read all put the job back in the queue with its attempt refunded
 * (`ownership.not-now`); the instance that does hold the repository, or this
 * one after it has taken the lease, runs it later. Only a repository this
 * worker's own configuration does not list or has switched off goes on to the
 * handler, which ends the job as ignored: nobody here will ever do that work.
 *
 * A repository that the configuration FILE dropped since the start is not
 * gone for good: a file read while it was being written looks the same, and a
 * person may put the repository back. Its jobs wait, uncounted, and go on by
 * themselves when it is back. They end after two weeks, or when a worker
 * starts without the repository.
 *
 * An event about a whole repository (a check at a commit, a push) is held to
 * the same rule. A job that names neither goes on, except one of an issue: it
 * always has a repository, so without a readable one it ends.
 */
export function ownedOrNotNow(
  deps: OwnedJobsDeps,
): (claimed: ClaimedJob) => Promise<Outcome | null> {
  /** Since when each dropped repository is known to be so. */
  const droppedSince = new Map<string, number>();
  return async (claimed) => {
    const { job } = claimed;
    const repo = repoOfJob(job, deps.defaultForgeId);
    if (repo === null) {
      if (!job.threadKey.startsWith("issue:")) return null;
      // Its repository is unknown, so nobody can say whether it is this instance's to work on.
      deps.log.event("ownership.no-repository.warn", { job_id: job.id, kind: job.kind });
      const summary = "the job of an issue does not name its repository";
      return { kind: "ignored", reason: "issue-repository-unknown", summary };
    }
    let reason: string | null;
    try {
      const decision = await deps.decide(repo, job);
      const dropped = !decision.allowed && decision.reason === "dropped";
      if (!dropped) droppedSince.delete(keyOf(repo));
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
    if (reason === "dropped") {
      const at = deps.now().getTime();
      const until = (droppedSince.get(keyOf(repo)) ?? at) + DROPPED_WAIT_MS;
      droppedSince.set(keyOf(repo), until - DROPPED_WAIT_MS);
      if (at >= until) {
        const summary = "the repository has been out of the configuration file for two weeks";
        return { kind: "ignored", reason: REPOSITORY_NOT_LISTED, summary };
      }
      throw new RepositoryNotListedError(new Date(at + DROPPED_LOOK_MS), new Date(until));
    }
    throw new NotOwnedNowError(reason, deps.retryAt());
  };
}

function keyOf({ forgeId, slug }: RepoRef): string {
  return `${forgeId} ${slug}`;
}
