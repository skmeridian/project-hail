/**
 * The ownership fence for Hail's own writes: a transaction that starts with
 * {@link fenceOwnership} commits only while the instance still holds the
 * repository under the epoch its work was decided under.
 *
 * Reading the lease and then writing is not enough: the lease can expire and
 * be taken over between the two. The fence reads the ownership row with a
 * share lock, which a takeover (an update of the same row) has to wait for,
 * so the takeover happens either before the fence, which then refuses, or
 * after the commit.
 */
import type { Db, Queryable, ReplaySafety } from "./db.js";
import { repoIdOfLease } from "./ownership.js";
import { holdThreadKey, ThreadRenamedError } from "./threadNames.js";
import type { ClassifiedError, OwnershipFence } from "./types.js";

/**
 * This instance no longer holds the repository under the epoch the work was
 * decided under. Nothing of the transaction may be committed.
 *
 * Classified `paused`: the job itself is still leased to this worker, so it
 * is handed back without spending an attempt and the instance that owns the
 * repository now can claim it at once.
 */
export class OwnershipLostError extends Error implements ClassifiedError {
  readonly retryClass = "paused" as const;
  /** Long past: again as soon as the retry policy allows, since the new owner need not wait. */
  readonly retryAt = new Date(0);
  constructor(repoId: string, options?: ErrorOptions) {
    super(`repository ownership lost: ${repoId}`, options);
    this.name = "OwnershipLostError";
  }
}

/** Runs one statement of an open transaction. Every `Queryable` in this module fits. */
export interface FenceTransaction {
  query(
    text: string,
    params: readonly (string | number)[],
  ): Promise<{ readonly rows: readonly unknown[] }>;
}

/**
 * Checks the fence inside the caller's transaction and holds it until that
 * transaction ends. Call it before the first write.
 *
 * Invariant: fails closed. Another holder, another epoch, an expired lease,
 * a share of this process that ran out (also when it has a newer one) and a
 * missing row all throw; so does a fence without a share, or whose epoch is
 * not a positive whole number, without asking the database.
 *
 * Outside a transaction the lock ends with the statement and protects
 * nothing; use {@link fencedTransaction} when there is no transaction yet.
 *
 * @throws {OwnershipLostError} when the fence does not hold; let it roll the transaction back.
 */
export async function fenceOwnership(tx: FenceTransaction, fence: OwnershipFence): Promise<void> {
  const { repoId, instanceId, epoch, share } = fence;
  if (!Number.isSafeInteger(epoch) || epoch <= 0 || share === null)
    throw new OwnershipLostError(repoId);
  const held = await tx.query(
    `SELECT 1 FROM repo_ownership
      WHERE repo_id = $1 AND instance_id = $2 AND epoch = $3::bigint
        AND expires_at > clock_timestamp()
        AND holders #>> ARRAY[$4::text, 'since'] = $5
        AND (holders #>> ARRAY[$4::text, 'until'])::timestamptz > clock_timestamp()
        FOR SHARE`,
    [repoId, instanceId, epoch, share.process, share.since],
  );
  if (held.rows.length !== 1) throw new OwnershipLostError(repoId);
}

/**
 * What a store is given to fence its writes: called with the open transaction
 * before the first write, it throws when this instance may no longer write
 * for the thread, which rolls the transaction back. The one seam for every
 * store of repository state.
 *
 * `takingFor` is given only by the write that settles whose key it is: the
 * immutable id of the repository that has the name now. It must be the leased one.
 */
export type WriteFence = (
  tx: FenceTransaction,
  threadKey: string,
  takingFor?: string,
) => Promise<void>;

/** The option every fenced store requires, so none can be built without a decision about the fence. */
export interface FencedStoreOptions {
  /** From {@link ownershipWriteFence}; a test or a tool that writes without one says {@link unfenced}. */
  readonly fence: WriteFence;
}

/**
 * The {@link WriteFence} of a running instance. `fenceFor` answers the lease
 * the work was decided under for the thread's repository, or null when this
 * instance holds none, which refuses the write. It must not answer with a
 * lease read afresh for a job that is already running: a worker that lost
 * the repository and took it back would then pass with stale decisions.
 *
 * It also refuses a key that is not, or no longer, a thread of the leased
 * repository ({@link holdThreadKey}). This is the one place that does, for
 * every store.
 * `DecisionFence` keeps that rule for a worker; `() => null` suits a process
 * that owns nothing, such as webhook ingest.
 */
export function ownershipWriteFence(
  fenceFor: (threadKey: string) => OwnershipFence | null,
): WriteFence {
  return async (tx, threadKey, takingFor) => {
    const held = fenceFor(threadKey);
    if (held === null) throw new OwnershipLostError(threadKey);
    await fenceOwnership(tx, held);
    const repoId = repoIdOfLease(held.repoId);
    if (takingFor === undefined) await holdThreadKey(tx, threadKey, repoId);
    else if (takingFor !== repoId) throw new ThreadRenamedError();
  };
}

/**
 * A {@link WriteFence} that lets every write through, for tests and for tools
 * that are allowed to write while no instance owns the repository. `reason`
 * says why at the call site. The composed worker never uses it; a test
 * rejects a call to it anywhere under `src/`.
 */
export function unfenced(reason: string): WriteFence {
  if (reason.trim() === "") throw new TypeError("an unfenced store needs a reason");
  return () => Promise.resolve();
}

/**
 * Runs one write of a thread's state in a transaction, after the fence.
 *
 * Invariant: the ownership row, then the thread row, is locked before any other row or advisory
 * lock, in every store, so fenced writes cannot deadlock with each other.
 * `fn` gets the try number (see `withDbRetry`).
 */
export function fencedWrite<T>(
  db: Db,
  fence: WriteFence,
  threadKey: string,
  safety: ReplaySafety,
  fn: (tx: Queryable, attempt: number) => Promise<T>,
  takingFor?: string,
): Promise<T> {
  return db.retry(safety, (attempt) =>
    db.transaction(async (tx) => {
      await fence(tx, threadKey, takingFor);
      return fn(tx, attempt);
    }),
  );
}

/** Runs `fn` in one transaction that commits only while `fence` holds. */
export function fencedTransaction<T>(
  db: Pick<Db, "transaction">,
  fence: OwnershipFence,
  fn: (tx: Queryable) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await fenceOwnership(tx, fence);
    return fn(tx);
  });
}
