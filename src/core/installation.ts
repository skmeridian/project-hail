import type { Queryable } from "./db.js";
import type { Logger } from "./types.js";

/**
 * The id of the installation this database belongs to. Requires
 * `migrations/180_installation.sql`, which writes it once.
 *
 * A copy of a database has the id of the original: do not point a restored
 * copy at the directories the original uses.
 *
 * @throws when there is none: nothing may then be taken for this installation's.
 */
export async function readInstallationId(db: Queryable): Promise<string> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM installation");
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("the database has no installation id");
  return id;
}

/** How long after a restore every write is looked for before it is made. */
export const LOOK_FIRST_DAYS = 90;

/**
 * Notes which database holds this installation, and tells whether writes may
 * be missing from its records. That is so for {@link LOOK_FIRST_DAYS} days
 * after the tables were found on another server, in another database, or on
 * another timeline of the same server: they came out of a backup then, and
 * what was done after that backup is not in them.
 *
 * Requires `migrations/263_installation_server.sql`. A server that does not
 * say who it is answers `true`: looking first costs one read for each write.
 * Safe to call by several workers at once.
 */
export async function mayHaveForgotten(
  db: Queryable,
  log: Pick<Logger, "event">,
): Promise<boolean> {
  let server: string | undefined;
  try {
    const { rows } = await db.query<{ server: string }>(
      `SELECT concat_ws(':', s.system_identifier, d.oid, c.timeline_id) AS server
         FROM pg_control_system() s, pg_control_checkpoint() c, pg_database d
        WHERE d.datname = current_database()`,
    );
    server = rows[0]?.server;
  } catch (error) {
    // Only a clear no of the server. A lost connection is not an answer.
    if (!isRefused(error)) throw error;
  }
  if (server === undefined) {
    log.event("database.server-unknown.warn", {});
    return true;
  }
  const moved = await db.query(
    `UPDATE installation SET server = $1, restored_at = now()
      WHERE server IS NOT NULL AND server <> $1`,
    [server],
  );
  if (moved.rowCount > 0) log.event("database.restored.warn", { lookFirstDays: LOOK_FIRST_DAYS });
  await db.query("UPDATE installation SET server = $1 WHERE server IS NULL", [server]);
  const { rows } = await db.query<{ recent: boolean }>(
    `SELECT COALESCE(restored_at > now() - make_interval(days => $1), false) AS recent
       FROM installation`,
    [LOOK_FIRST_DAYS],
  );
  return rows[0]?.recent === true;
}

/** `insufficient_privilege` or `undefined_function`: this server will never say. */
function isRefused(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "42501" || code === "42883";
}
