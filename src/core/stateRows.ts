import type { Db, Queryable, ReplaySafety } from "./db.js";
import { fencedWrite } from "./ownershipFence.js";
import type { FencedStoreOptions } from "./ownershipFence.js";
import { TransientError } from "./types.js";
import type { JobWriteMode } from "./types.js";

/**
 * What every store of per-thread pipeline state is given.
 *
 * Shadow mode moves the same state as live mode but nothing was sent, so its
 * rows must never be taken for real ones. Each row says in which mode it was
 * written, and a store reads only the rows of the thread's current mode.
 */
export interface StateStoreOptions extends FencedStoreOptions {
  /**
   * True unless the thread's repository is live right now. Asked at every
   * call. Required, so no composition can forget it and record a shadow run
   * as real; an answer in doubt is `true`.
   */
  readonly isShadow: (threadKey: string) => boolean;
  /**
   * Asked before a row is written as live; rejects when another process of
   * this instance has recorded a stricter mode for the repository, or when
   * that cannot be read. Never asked for a shadow row.
   */
  readonly assertLive?: (threadKey: string) => Promise<void>;
}

/**
 * Thrown when a job writes state in a mode that no longer holds for the
 * thread's repository. Nothing was written. Transient: the job starts over in
 * the mode that holds then.
 */
export class StateModeChangedError extends TransientError {
  constructor(threadKey: string) {
    super(`the write mode of ${threadKey} changed while the job ran; nothing was recorded`);
    this.name = "StateModeChangedError";
  }
}

/** First key of the advisory lock that serialises writes to one thread's state rows. */
const STATE_LOCK_SPACE = 4_241_003;

async function lockState(tx: Queryable, threadKey: string): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock($1, hashtext($2))`, [STATE_LOCK_SPACE, threadKey]);
}

/**
 * Runs one write to a thread's state rows: in a transaction, after the
 * fence, and one at a time per thread, so a write may read what it builds on
 * (the next position of a log) without losing a race.
 *
 * `fn` gets the row mode, decided once for the whole call, and the try
 * number (see `withDbRetry`).
 *
 * `writes` is the mode the calling job is pinned to. A row of one mode is
 * never written by a job of the other, and a live row only while
 * {@link StateStoreOptions.assertLive} allows it. `any` is for a write that
 * adds nothing live, such as a withdrawal or a heartbeat: it is made in every
 * mode, because a stricter mode must never keep a permission in force.
 *
 * @throws {StateModeChangedError} when `writes` is given and is not the mode of the thread now.
 */
export async function writeState<T>(
  db: Db,
  options: StateStoreOptions,
  threadKey: string,
  safety: ReplaySafety,
  fn: (tx: Queryable, shadow: boolean, attempt: number) => Promise<T>,
  writes?: JobWriteMode | "any",
): Promise<T> {
  const shadow = options.isShadow(threadKey);
  if (writes !== undefined && writes !== "any" && (writes !== "live") !== shadow) {
    throw new StateModeChangedError(threadKey);
  }
  if (!shadow && writes !== "any") await options.assertLive?.(threadKey);
  return fencedWrite(db, options.fence, threadKey, safety, async (tx, attempt) => {
    await lockState(tx, threadKey);
    return fn(tx, shadow, attempt);
  });
}

/**
 * Moves a thread's state rows to a new key after a rename. Unlike the other
 * tables, these may already hold rows under the new key: consent is refreshed
 * before the thread itself is looked up. What was read under the new key is
 * newer and stands, except that a spent grant stays spent; counters add up; the two verdict logs become one, oldest
 * first.
 */
export async function rekeyState(tx: Queryable, from: string, to: string): Promise<void> {
  for (const key of [from, to].sort()) await lockState(tx, key);
  const keys = [from, to];
  await tx.query(
    `DELETE FROM opt_in o WHERE o.thread_key = $1
       AND EXISTS (SELECT 1 FROM opt_in n WHERE n.thread_key = $2 AND n.shadow = o.shadow)`,
    keys,
  );
  await tx.query(
    `DELETE FROM command_consent o WHERE o.thread_key = $1
       AND EXISTS (SELECT 1 FROM command_consent n WHERE n.thread_key = $2 AND n.shadow = o.shadow)`,
    keys,
  );
  await tx.query(
    `DELETE FROM limit_grant n WHERE n.thread_key = $2 AND n.use_write_id IS NULL
       AND EXISTS (SELECT 1 FROM limit_grant o
                   WHERE o.thread_key = $1 AND o.shadow = n.shadow AND o.comment_id = n.comment_id
                     AND o.use_write_id IS NOT NULL)`,
    keys,
  );
  await tx.query(
    `DELETE FROM limit_grant o WHERE o.thread_key = $1
       AND EXISTS (SELECT 1 FROM limit_grant n
                   WHERE n.thread_key = $2 AND n.shadow = o.shadow AND n.comment_id = o.comment_id)`,
    keys,
  );
  await tx.query(
    `INSERT INTO step_budget (thread_key, shadow, step, head, used)
     SELECT $2, shadow, step, head, used FROM step_budget WHERE thread_key = $1
     ON CONFLICT (thread_key, shadow, step, head)
     DO UPDATE SET used = step_budget.used + EXCLUDED.used, updated_at = now()`,
    keys,
  );
  await tx.query(`DELETE FROM step_budget WHERE thread_key = $1`, [from]);
  await tx.query(
    `UPDATE verdict v SET seq = v.seq + o.last
     FROM (SELECT shadow, max(seq) AS last FROM verdict WHERE thread_key = $1 GROUP BY shadow) o
     WHERE v.thread_key = $2 AND v.shadow = o.shadow`,
    keys,
  );
  for (const table of ["opt_in", "command_consent", "limit_grant", "verdict", "agent_run"]) {
    await tx.query(`UPDATE ${table} SET thread_key = $2 WHERE thread_key = $1`, keys);
  }
}
