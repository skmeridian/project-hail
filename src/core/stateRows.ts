import type { Db, Queryable, ReplaySafety } from "./db.js";
import { fencedWrite } from "./ownershipFence.js";
import type { FencedStoreOptions } from "./ownershipFence.js";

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
 */
export async function writeState<T>(
  db: Db,
  options: StateStoreOptions,
  threadKey: string,
  safety: ReplaySafety,
  fn: (tx: Queryable, shadow: boolean, attempt: number) => Promise<T>,
): Promise<T> {
  const shadow = options.isShadow(threadKey);
  return fencedWrite(db, options.fence, threadKey, safety, async (tx, attempt) => {
    await lockState(tx, threadKey);
    return fn(tx, shadow, attempt);
  });
}

/**
 * Moves a thread's state rows to a new key after a rename. Unlike the other
 * tables, these may already hold rows under the new key: consent is refreshed
 * before the thread itself is looked up. What was read under the new key is
 * newer and stands, except that a spent grant stays spent and the earlier start of the loop counts; counters add up; the two verdict logs become one, oldest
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
    `UPDATE loop_start n SET started_at = LEAST(n.started_at, o.started_at)
     FROM loop_start o WHERE o.thread_key = $1 AND n.thread_key = $2 AND n.shadow = o.shadow`,
    keys,
  );
  await tx.query(
    `DELETE FROM loop_start o WHERE o.thread_key = $1
       AND EXISTS (SELECT 1 FROM loop_start n WHERE n.thread_key = $2 AND n.shadow = o.shadow)`,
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
  await tx.query(
    `DELETE FROM shadow_commit o WHERE o.thread_key = $1
       AND EXISTS (SELECT 1 FROM shadow_commit n WHERE n.thread_key = $2 AND n.head_sha = o.head_sha)`,
    keys,
  );
  await tx.query(
    `DELETE FROM shadow_patch o WHERE o.thread_key = $1
       AND EXISTS (SELECT 1 FROM shadow_patch n WHERE n.thread_key = $2 AND n.head_sha = o.head_sha)`,
    keys,
  );
  await tx.query(
    `DELETE FROM shadow_decision o WHERE o.thread_key = $1
       AND EXISTS (SELECT 1 FROM shadow_decision n WHERE n.thread_key = $2 AND n.head_sha = o.head_sha)`,
    keys,
  );
  for (const table of [
    "opt_in",
    "loop_start",
    "command_consent",
    "limit_grant",
    "verdict",
    "agent_run",
    "conflict_try",
    "shadow_commit",
    "shadow_patch",
    "shadow_decision",
  ]) {
    await tx.query(`UPDATE ${table} SET thread_key = $2 WHERE thread_key = $1`, keys);
  }
}
