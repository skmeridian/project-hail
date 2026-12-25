import type { Queryable } from "./db.js";
import { isUniqueViolation } from "./dbErrors.js";
import { twinOutcome } from "./jobRow.js";
import { QUEUED_DEDUPE_INDEX, releasing } from "./queueSql.js";

/** The `error` of a job that was queued again because its repository was renamed while it ran. */
export const RENAMED_WHILE_RUNNING = "thread-renamed";

/**
 * The dedupe key of a job of thread `$1` under the thread's new key `$2`. It
 * starts with the thread key; left as it was, the next job of a repository
 * that takes the old name would be merged into this one and lost.
 */
const NEW_DEDUPE_KEY = `CASE WHEN starts_with(dedupe_key, $1 || ':')
  THEN $2 || substr(dedupe_key, length($1) + 1) ELSE dedupe_key END`;

/**
 * Lets the jobs of a thread follow it to its new key, inside the transaction
 * that moves the thread. Finished jobs keep the key they ran under.
 *
 * A job that is running loses its lease and is queued again under the new
 * key. It read its facts under the old one and would write there: the lost
 * lease stops it (its handler is aborted at the next heartbeat, nothing more
 * is sent, its ending is refused) and the next claim decides again from what
 * the thread holds by then. The rename is nobody's failure, so the attempt
 * and the claim are given back. A job whose work a queued one already carries
 * under the new key ends as superseded.
 */
export async function moveJobs(tx: Queryable, from: string, to: string): Promise<void> {
  const twin = JSON.stringify(twinOutcome());
  await tx.query(
    `UPDATE job o SET state = 'done', outcome = $3::jsonb, finished_at = now(), updated_at = now()
     WHERE o.thread_key = $1 AND o.state = 'queued'
       AND EXISTS (SELECT 1 FROM job n
                   WHERE n.state = 'queued' AND n.id <> o.id AND n.dedupe_key = ${NEW_DEDUPE_KEY.replaceAll("dedupe_key", "o.dedupe_key")})`,
    [from, to, twin],
  );
  await tx.query(
    `UPDATE job SET thread_key = $2, dedupe_key = ${NEW_DEDUPE_KEY}, updated_at = now()
     WHERE thread_key = $1 AND state = 'queued'`,
    [from, to],
  );
  await tx.query("SAVEPOINT running_job");
  try {
    await tx.query(
      releasing(`UPDATE job
         SET state = 'queued', thread_key = $2, dedupe_key = ${NEW_DEDUPE_KEY}, error = $3, attempts = GREATEST(attempts - 1, 0),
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
      [from, to, twin],
    );
  }
}
