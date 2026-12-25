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
import type { Db, Queryable } from "./db.js";
import { LeaseLostError } from "./types.js";
import type { OwnershipFence } from "./types.js";

/**
 * This instance no longer holds the repository under the epoch the work was
 * decided under. Nothing of the transaction may be committed.
 */
export class OwnershipLostError extends LeaseLostError {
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
 * Invariant: fails closed. Another holder, another epoch, an expired lease
 * and a missing row all throw; so does a fence whose epoch is not a positive
 * whole number, without asking the database.
 *
 * Outside a transaction the lock ends with the statement and protects
 * nothing; use {@link fencedTransaction} when there is no transaction yet.
 *
 * @throws {OwnershipLostError} when the fence does not hold; let it roll the transaction back.
 */
export async function fenceOwnership(tx: FenceTransaction, fence: OwnershipFence): Promise<void> {
  const { repoId, instanceId, epoch } = fence;
  if (!Number.isSafeInteger(epoch) || epoch <= 0) throw new OwnershipLostError(repoId);
  const held = await tx.query(
    `SELECT 1 FROM repo_ownership
      WHERE repo_id = $1 AND instance_id = $2 AND epoch = $3::bigint
        AND expires_at > clock_timestamp()
        FOR SHARE`,
    [repoId, instanceId, epoch],
  );
  if (held.rows.length !== 1) throw new OwnershipLostError(repoId);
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
