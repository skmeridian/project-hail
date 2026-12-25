import type { Queryable } from "./db.js";

/**
 * The id of the installation this database belongs to. Requires
 * `migrations/101_installation.sql`, which writes it once.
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
