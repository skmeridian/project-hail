/** How many checkouts of a pull request are still on a machine although nobody uses them any more. */
import type { Queryable } from "./db.js";
import { CHECKOUT_OF } from "./types.js";

/**
 * Counts the checkouts of one pull request that were given back and could not
 * be removed yet, or that a process may still write to: they were given up,
 * their removal has begun, or a row still depends on them.
 *
 * Invariants: a checkout a healthy job works in is not counted. Neither is one
 * that is kept for the next job and whose time ran out while nobody needed it:
 * giving one up ends its time at once, so it ends no later than its last use.
 * Ask between two agent runs, when no row of a running process depends on it. The count
 * is by machine: each has a disk of its own, and only its own cleanup frees it.
 */
export async function countLeftCheckouts(
  db: Queryable,
  at: { readonly host: string; readonly threadKey: string },
): Promise<number> {
  const result = await db.query(
    `SELECT c.id FROM resource c
     WHERE c.state <> 'released' AND c.host = $1 AND c.meta->>$2 = $3
       AND (c.state = 'releasing' OR c.expires_at <= c.last_used_at OR EXISTS (
         SELECT 1 FROM resource p WHERE p.depends_on = c.id AND p.state <> 'released'))`,
    [at.host, CHECKOUT_OF, at.threadKey],
  );
  return result.rows.length;
}
