/** How many checkouts of a pull request are still on a machine although nobody uses them any more. */
import type { Queryable } from "./db.js";
import { CHECKOUT_OF } from "./types.js";

/**
 * Counts the checkouts of one pull request that were given back and could not
 * be removed yet, or that a process may still write to: their time is up,
 * their removal has begun, or a row still depends on them.
 *
 * Invariant: a checkout a healthy job works in is not counted. Ask between
 * two agent runs, when no row of a running process depends on it. The count
 * is by machine: each has a disk of its own, and only its own cleanup frees it.
 */
export async function countLeftCheckouts(
  db: Queryable,
  at: { readonly host: string; readonly threadKey: string; readonly now: Date },
): Promise<number> {
  const result = await db.query(
    `SELECT c.id FROM resource c
     WHERE c.state <> 'released' AND c.host = $1 AND c.meta->>$2 = $3
       AND (c.state = 'releasing' OR c.expires_at <= $4 OR EXISTS (
         SELECT 1 FROM resource p WHERE p.depends_on = c.id AND p.state <> 'released'))`,
    [at.host, CHECKOUT_OF, at.threadKey, at.now],
  );
  return result.rows.length;
}
