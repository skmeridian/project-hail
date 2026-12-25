import { AsyncLocalStorage } from "node:async_hooks";

import { OwnershipLostError, fenceOwnership } from "../../core/ownershipFence.js";
import type { FenceTransaction } from "../../core/ownershipFence.js";
import type { Lease, OwnershipFence } from "../../core/types.js";

interface JobFence {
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
 * Invariant: a write outside a running job, for another thread than the
 * job's own, or under a lease that has been taken over is refused.
 */
export class JobFences {
  private readonly admitted = new Map<string, JobFence>();
  private readonly current = new AsyncLocalStorage<JobFence | undefined>();

  /** Notes the lease a claimed job may run under, before its handler starts. */
  admit(threadKey: string, lease: Lease, fence: OwnershipFence): void {
    this.admitted.set(claimOf(lease), { threadKey, fence });
  }

  /** Runs a job's handler under the lease it was admitted with; without one, its writes are refused. */
  run<T>(lease: Lease, handler: () => Promise<T>): Promise<T> {
    const claim = claimOf(lease);
    const admitted = this.admitted.get(claim);
    this.admitted.delete(claim);
    return this.current.run(admitted, handler);
  }

  /** The fence the state stores run inside each write's transaction. */
  readonly check = async (tx: FenceTransaction, threadKey: string): Promise<void> => {
    const job = this.current.getStore();
    if (job?.threadKey !== threadKey) throw new OwnershipLostError(threadKey);
    await fenceOwnership(tx, job.fence);
  };
}
