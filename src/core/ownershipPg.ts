/**
 * The Postgres ownership store.
 *
 * Invariants protected here: one row per repository (primary key); `claim`
 * is a single INSERT ... ON CONFLICT whose update applies only to the
 * caller's own row or an expired one, so of any number of simultaneous claims
 * exactly one wins and an unexpired lease is never taken; `renew` and
 * `release` match on the instance id and this process's own share; the shares
 * are in the lease's own row, so one row lock decides who leaves last; every newly
 * taken lease raises `epoch`, and a row is never deleted, so an epoch is never
 * reused; and every expiry comparison uses the
 * database clock (`clock_timestamp()`, read once per statement), never the
 * calling host's.
 */
import { assertLeaseTtl } from "./ownership.js";
import type { OwnershipClaim, RepoOwnership, RepoOwnershipStore, ShareOptions } from "./types.js";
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

function toOwnership(row: Record<string, unknown>, process: string): RepoOwnership {
  const since = row["since"];
  return {
    repoId: String(row["repo_id"]),
    instanceId: String(row["instance_id"]),
    epoch: toEpoch(row["epoch"]),
    claimedAt: toDate(row["claimed_at"]),
    expiresAt: toDate(row["expires_at"]),
    share: typeof since === "string" ? { process, since } : null,
  };
}

function assertIds(repoId: string, instanceId: string): void {
  if (repoId === "" || instanceId === "") {
    throw new RangeError("ownership needs a repository id and an instance id");
  }
}

/** When the share of process `id` (a SQL expression) in `holders` runs out; null when it has none. */
const until = (holders: string, id: string): string =>
  `(${holders} #>> ARRAY[${id}, 'until'])::timestamptz`;

/** The entries of `holders` that are live at `at`. Both are SQL expressions. */
const liveShares = (holders: string, at: string): string =>
  `(SELECT entry.key, entry.value FROM jsonb_each(${holders}) AS entry
     WHERE (entry.value ->> 'until')::timestamptz > ${at})`;

/**
 * SQL: whether, for this lease in force, another worker of the instance than
 * `process` (a SQL expression) looks after the repository. One that only ends
 * what is left there counts while `process` has no live share itself: two that
 * both end it do not wait for each other.
 */
export const sharedWithOther = (process: string): string =>
  `EXISTS (SELECT 1 FROM ${liveShares("holders", "now()")} AS live WHERE live.key <> ${process}
     AND (NOT live.value ? 'ending' OR (${until("holders", process)} > now()) IS NOT TRUE))`;

/** The caller's instance holds the lease now, seen from the claim's `ON CONFLICT`. */
const OURS = "held.instance_id = EXCLUDED.instance_id AND held.expires_at > EXCLUDED.claimed_at";

/**
 * Builds the ownership store of one process over a database connection.
 * `process` must be unique for each start of a process: two that share it
 * would give up each other's share. Requires migrations 113, 114 and 183.
 */
export function createRepoOwnershipStore(db: Queryable, process: string): RepoOwnershipStore {
  if (process === "") throw new RangeError("ownership needs a process id");

  async function owner(repoId: string): Promise<RepoOwnership | null> {
    const result = await db.query(
      `SELECT ${COLUMNS},
              CASE WHEN ${until("holders", "$2::text")} > clock_timestamp()
                   THEN holders #>> ARRAY[$2::text, 'since'] END AS since
         FROM repo_ownership WHERE repo_id = $1 AND expires_at > clock_timestamp()`,
      [repoId, process],
    );
    const row = result.rows[0];
    return row === undefined ? null : toOwnership(row, process);
  }

  return {
    owner,

    async claim(
      repoId: string,
      instanceId: string,
      ttlMs: number,
      share: ShareOptions = {},
    ): Promise<OwnershipClaim> {
      assertIds(repoId, instanceId);
      assertLeaseTtl(ttlMs);
      // A share that is still live keeps its `since`; one that ran out gets a new one.
      const result = await db.query(
        `WITH t AS MATERIALIZED (
           SELECT at, at + $3::double precision * interval '1 millisecond' AS until
             FROM (SELECT clock_timestamp() AS at) AS clock)
         INSERT INTO repo_ownership AS held (${COLUMNS}, holders)
         SELECT $1::text, $2::text, 1, t.at, t.until,
                jsonb_build_object($4::text, jsonb_build_object('since', t.at, 'until', t.until)
                  || CASE WHEN $5::boolean THEN '{"ending": true}'::jsonb ELSE '{}'::jsonb END)
           FROM t
         ON CONFLICT (repo_id) DO UPDATE
           SET instance_id = EXCLUDED.instance_id,
               epoch = CASE WHEN ${OURS} THEN held.epoch ELSE held.epoch + 1 END,
               claimed_at = CASE WHEN ${OURS} THEN held.claimed_at ELSE EXCLUDED.claimed_at END,
               expires_at = CASE WHEN ${OURS} THEN GREATEST(held.expires_at, EXCLUDED.expires_at)
                                 ELSE EXCLUDED.expires_at END,
               holders = CASE WHEN NOT (${OURS}) THEN EXCLUDED.holders ELSE
                 COALESCE((SELECT jsonb_object_agg(key, value)
                             FROM ${liveShares("held.holders", "EXCLUDED.claimed_at")} AS live), '{}')
                 || CASE WHEN ${until("held.holders", "$4::text")} > EXCLUDED.claimed_at
                         THEN jsonb_set(EXCLUDED.holders, ARRAY[$4::text, 'since'],
                                        held.holders #> ARRAY[$4::text, 'since'])
                         ELSE EXCLUDED.holders END END
           WHERE held.instance_id = EXCLUDED.instance_id OR held.expires_at <= EXCLUDED.claimed_at
         RETURNING ${COLUMNS}, claimed_at = (SELECT at FROM t) AS taken,
                   holders #>> ARRAY[$4::text, 'since'] AS since`,
        [repoId, instanceId, ttlMs, process, share.ending === true],
      );
      const row = result.rows[0];
      if (row === undefined) return { held: false, owner: await owner(repoId) };
      return { held: true, ownership: toOwnership(row, process), taken: row["taken"] === true };
    },

    async renew(repoId: string, instanceId: string, ttlMs: number): Promise<boolean> {
      assertIds(repoId, instanceId);
      assertLeaseTtl(ttlMs);
      const result = await db.query(
        `UPDATE repo_ownership
            SET expires_at = GREATEST(expires_at, t.until),
                holders = jsonb_set(holders, ARRAY[$4::text, 'until'], to_jsonb(t.until))
           FROM (SELECT clock_timestamp() + $3::double precision * interval '1 millisecond' AS until) AS t
          WHERE repo_id = $1 AND instance_id = $2 AND expires_at > clock_timestamp()
            AND ${until("holders", "$4::text")} > clock_timestamp()`,
        [repoId, instanceId, ttlMs, process],
      );
      return result.rowCount === 1;
    },

    async release(repoId: string, instanceId: string): Promise<boolean> {
      // The lease lasts as long as the longest share that is left. Without one the row
      // stays, expired, so the next holder's epoch is higher than this one's.
      const result = await db.query(
        `UPDATE repo_ownership
            SET holders = holders - $3::text,
                expires_at = COALESCE(
                  (SELECT max((value ->> 'until')::timestamptz)
                     FROM ${liveShares("holders - $3::text", "clock_timestamp()")} AS live),
                  GREATEST(clock_timestamp(), claimed_at + interval '1 microsecond'))
          WHERE repo_id = $1 AND instance_id = $2 AND expires_at > clock_timestamp()
            AND holders ? $3::text`,
        [repoId, instanceId, process],
      );
      return result.rowCount === 1;
    },
  };
}
