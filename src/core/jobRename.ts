import type { Queryable } from "./db.js";
import { isUniqueViolation } from "./dbErrors.js";
import { twinOutcome } from "./jobRow.js";
import { QUEUED_DEDUPE_INDEX, releasing } from "./queueSql.js";

/** The `error` of a job that was queued again because its repository was renamed while it ran. */
export const RENAMED_WHILE_RUNNING = "thread-renamed";

/**
 * Lets the jobs of a thread follow it to its new key, inside the transaction
 * that moves the thread. Finished jobs keep the key they ran under.
 *
 * A job that is running loses its lease and is queued again under the new
 * key. It read its facts under the old one and would write there: the lost
 * lease stops it (its handler is aborted at the next heartbeat, nothing more
 * is sent, its ending is refused) and the next claim decides again from what
 * the thread holds by then. The rename is nobody's failure, so the attempt
 * and the claim are given back. A queued twin that carries the same work
 * makes the running job end as superseded.
 */
export async function moveJobs(tx: Queryable, from: string, to: string): Promise<void> {
  await tx.query(
    `UPDATE job SET thread_key = $2, updated_at = now() WHERE thread_key = $1 AND state = 'queued'`,
    [from, to],
  );
  await tx.query("SAVEPOINT running_job");
  try {
    await tx.query(
      releasing(`UPDATE job
         SET state = 'queued', thread_key = $2, error = $3, attempts = GREATEST(attempts - 1, 0),
             claimed_by = NULL, lease_token = NULL, claimed_at = NULL, heartbeat_at = NULL,
             last_activity_at = NULL, available_at = now(), updated_at = now()
         WHERE thread_key = $1 AND state = 'claimed'`),
      [from, to, RENAMED_WHILE_RUNNING],
    );
  } catch (err) {
    if (!isUniqueViolation(err, QUEUED_DEDUPE_INDEX)) throw err;
    await tx.query("ROLLBACK TO SAVEPOINT running_job");
    await tx.query(
      releasing(`UPDATE job
         SET state = 'done', thread_key = $2, outcome = $3::jsonb, lease_token = NULL,
             finished_at = now(), updated_at = now()
         WHERE thread_key = $1 AND state = 'claimed'`),
      [from, to, JSON.stringify(twinOutcome())],
    );
  }
}
