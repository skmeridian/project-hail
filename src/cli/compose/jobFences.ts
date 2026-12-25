import { AsyncLocalStorage } from "node:async_hooks";

import { OwnershipLostError, fenceOwnership } from "../../core/ownershipFence.js";
import type { WriteFence } from "../../core/ownershipFence.js";
import type { ClaimedJob, Lease, OwnershipFence } from "../../core/types.js";

/** Admissions kept. Far above the jobs a worker runs at once, so only finished ones are ever dropped. */
const KEPT_ADMISSIONS = 1000;

interface Admission {
  readonly claim: string;
  readonly threadKey: string;
  readonly fence: OwnershipFence;
}

const claimOf = (lease: Lease): string =>
  lease.token ?? `${lease.jobId}/${lease.workerId}/${String(lease.attempt)}`;

/**
 * Ties every write to a thread's state to the ownership lease the writing
 * job was started under.
 *
 * The epoch is the one the job's preflight read, never one read at write
 * time: an instance that lost a repository and took it back would otherwise
 * pass with decisions made before the loss. It belongs to the claim and not
 * to the thread: a job that lost its queue lease but is still running must
 * not write under the epoch of the job that replaced it. The handler's
 * asynchronous context carries it, so handlers need not know of it.
 *
 * Invariant: both fences fail closed. No admission, another thread than the
 * job's own and a lease that has been taken over are all refused.
 */
export class JobFences {
  /** The last job admitted for each thread, oldest first. The queue runs one job per thread at a time. */
  private readonly admitted = new Map<string, Admission>();
  private readonly current = new AsyncLocalStorage<Admission | undefined>();

  /** Notes the lease a claimed job may run under, before its handler starts. */
  admit({ job: { threadKey }, lease }: ClaimedJob, fence: OwnershipFence): void {
    this.admitted.delete(threadKey);
    this.admitted.set(threadKey, { claim: claimOf(lease), threadKey, fence });
    for (const oldest of this.admitted.keys()) {
      if (this.admitted.size <= KEPT_ADMISSIONS) break;
      this.admitted.delete(oldest);
    }
  }

  /** Runs a job's handler under the lease it was admitted with; without one, its writes are refused. */
  run<T>({ job, lease }: ClaimedJob, handler: () => Promise<T>): Promise<T> {
    const admission = this.admitted.get(job.threadKey);
    return this.current.run(admission?.claim === claimOf(lease) ? admission : undefined, handler);
  }

  /** For the stores the handlers write to: passes only inside a running job, for its own thread. */
  readonly inJob: WriteFence = async (tx, threadKey) => {
    const job = this.current.getStore();
    if (job?.threadKey !== threadKey) throw new OwnershipLostError(threadKey);
    await fenceOwnership(tx, job.fence);
  };

  /**
   * For what the worker itself records about a job after the handler ended
   * (the retry budget): the lease the thread's last job was admitted under.
   */
  readonly afterJob: WriteFence = async (tx, threadKey) => {
    const last = this.admitted.get(threadKey);
    if (last === undefined) throw new OwnershipLostError(threadKey);
    await fenceOwnership(tx, last.fence);
  };
}
