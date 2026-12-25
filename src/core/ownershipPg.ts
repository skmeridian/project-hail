/**
 * The Postgres ownership store.
 *
 * Invariants protected here: one row per repository (primary key); `claim`
 * is a single INSERT ... ON CONFLICT whose update applies only to the
 * caller's own row or an expired one, so of any number of simultaneous claims
 * exactly one wins and an unexpired lease is never taken; `renew` and
 * `release` match on the instance id; every newly
 * taken lease raises `epoch`, and a row is never deleted, so an epoch is never
 * reused; and every expiry comparison uses the
 * database clock (`clock_timestamp()`, read once per statement), never the
 * calling host's.
 */
import { assertLeaseTtl } from "./ownership.js";
import type { OwnershipClaim, RepoOwnership, RepoOwnershipStore } from "./types.js";
import type { Queryable } from "./usageStore.js";

const COLUMNS = "repo_id, instance_id, epoch, claimed_at, expires_at";

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  throw new TypeError("repo_ownership returned a timestamp that is not a date");
}

/** `bigint` arrives as text. An epoch that is not a positive whole number fences nothing, so it is an error. */
function toEpoch(value: unknown): number {
  const epoch = typeof value === "string" ? Number(value) : value;
  if (typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch > 0) return epoch;
  throw new TypeError("repo_ownership returned an epoch that is not a positive whole number");
}

function toOwnership(row: Record<string, unknown>): RepoOwnership {
  return {
    repoId: String(row["repo_id"]),
    instanceId: String(row["instance_id"]),
    epoch: toEpoch(row["epoch"]),
    claimedAt: toDate(row["claimed_at"]),
    expiresAt: toDate(row["expires_at"]),
  };
}

function assertIds(repoId: string, instanceId: string): void {
  if (repoId === "" || instanceId === "") {
    throw new RangeError("ownership needs a repository id and an instance id");
  }
}

/** Builds the ownership store over a database connection. Requires migrations 113 and 114. */
export function createRepoOwnershipStore(db: Queryable): RepoOwnershipStore {
  async function owner(repoId: string): Promise<RepoOwnership | null> {
    const result = await db.query(
      `SELECT ${COLUMNS} FROM repo_ownership WHERE repo_id = $1 AND expires_at > clock_timestamp()`,
      [repoId],
    );
    const row = result.rows[0];
    return row === undefined ? null : toOwnership(row);
  }

  return {
    owner,

    async claim(repoId: string, instanceId: string, ttlMs: number): Promise<OwnershipClaim> {
      assertIds(repoId, instanceId);
      assertLeaseTtl(ttlMs);
      const result = await db.query(
        `WITH t AS MATERIALIZED (SELECT clock_timestamp() AS at)
         INSERT INTO repo_ownership AS held (${COLUMNS})
         SELECT $1::text, $2::text, 1, t.at, t.at + $3::double precision * interval '1 millisecond' FROM t
         ON CONFLICT (repo_id) DO UPDATE
           SET instance_id = EXCLUDED.instance_id,
               epoch = CASE
                 WHEN held.instance_id = EXCLUDED.instance_id AND held.expires_at > EXCLUDED.claimed_at
                 THEN held.epoch ELSE held.epoch + 1 END,
               claimed_at = CASE
                 WHEN held.instance_id = EXCLUDED.instance_id AND held.expires_at > EXCLUDED.claimed_at
                 THEN held.claimed_at ELSE EXCLUDED.claimed_at END,
               expires_at = EXCLUDED.expires_at
           WHERE held.instance_id = EXCLUDED.instance_id OR held.expires_at <= EXCLUDED.claimed_at
         RETURNING ${COLUMNS}, claimed_at = (SELECT at FROM t) AS taken`,
        [repoId, instanceId, ttlMs],
      );
      const row = result.rows[0];
      if (row === undefined) return { held: false, owner: await owner(repoId) };
      return { held: true, ownership: toOwnership(row), taken: row["taken"] === true };
    },

    async renew(repoId: string, instanceId: string, ttlMs: number): Promise<boolean> {
      assertIds(repoId, instanceId);
      assertLeaseTtl(ttlMs);
      const result = await db.query(
        `UPDATE repo_ownership
            SET expires_at = clock_timestamp() + $3::double precision * interval '1 millisecond'
          WHERE repo_id = $1 AND instance_id = $2 AND expires_at > clock_timestamp()`,
        [repoId, instanceId, ttlMs],
      );
      return result.rowCount === 1;
    },

    async release(repoId: string, instanceId: string): Promise<boolean> {
      // The row stays, expired, so the next holder's epoch is higher than this one's.
      const result = await db.query(
        `UPDATE repo_ownership
            SET expires_at = GREATEST(clock_timestamp(), claimed_at + interval '1 microsecond')
          WHERE repo_id = $1 AND instance_id = $2 AND expires_at > clock_timestamp()`,
        [repoId, instanceId],
      );
      return result.rowCount === 1;
    },
  };
}
