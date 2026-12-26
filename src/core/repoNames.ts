/**
 * Which repository has a name now, and what a change of names does to what
 * is listed under one: the pauses of repositories and their poll cursors.
 *
 * Invariant: a pause belongs to one repository, known by the code host's
 * immutable id. `breaker.scope_id` is only where it is listed: the
 * repository's name of today, or its id while it has none. A pause is never
 * left where the next repository with the name would find it. It is dropped
 * only for a longer one of the same repository.
 *
 * Invariant: a poll cursor is never left under a name its repository lost.
 */
import type { Queryable } from "./db.js";

/** First key of the advisory lock that serialises changes of repository names. */
const NAME_LOCK_SPACE = 4_241_004;

interface Owner {
  readonly forge: string;
  readonly repoId: string;
}

/** Where the pause of a repository without a known name is listed. No repository name contains a colon. */
export function idScope({ forge, repoId }: Owner): string {
  return forge === "" ? `id:${repoId}` : `id:${repoId}@${forge}`;
}

/**
 * Records that a repository was seen under a name, inside the transaction
 * that creates or re-keys its thread. If the name was another repository's,
 * that one has lost it, and its pause leaves the name with it.
 */
export async function seeRepoName(
  tx: Queryable,
  forge: string,
  repoId: string,
  repo: string,
): Promise<void> {
  const known = await tx.query(
    `SELECT 1 FROM repo_name WHERE forge = $1 AND repo_id = $2 AND repo = $3 AND held`,
    [forge, repoId, repo],
  );
  if (known.rowCount > 0) return;
  await tx.query(`SELECT pg_advisory_xact_lock($1, hashtext($2))`, [NAME_LOCK_SPACE, forge]);
  const rows = await tx.query<{ repo_id: string; repo: string; held: boolean }>(
    `SELECT repo_id, repo, held FROM repo_name
     WHERE forge = $1 AND (repo_id = $2 OR (repo = $3 AND held))
     ORDER BY repo_id FOR UPDATE`,
    [forge, repoId, repo],
  );
  const own = rows.rows.find((row) => row.repo_id === repoId);
  const loser = rows.rows.find((row) => row.repo_id !== repoId);
  if (loser !== undefined) {
    const owner = { forge, repoId: loser.repo_id };
    await movePause(tx, owner, repo, idScope(owner));
    await tx.query(`DELETE FROM poll_cursor WHERE repo_key = $1`, [repoKeyIn(forge, repo)]);
    await tx.query(`UPDATE repo_name SET held = false WHERE forge = $1 AND repo_id = $2`, [
      forge,
      loser.repo_id,
    ]);
  }
  if (own !== undefined) {
    const owner = { forge, repoId };
    await movePause(tx, owner, own.held ? own.repo : idScope(owner), repo);
    // A name that was lost took its cursor with it.
    if (own.held) await moveCursor(tx, repoKeyIn(forge, own.repo), repoKeyIn(forge, repo));
  }
  await tx.query(
    `INSERT INTO repo_name (forge, repo_id, repo, held) VALUES ($1, $2, $3, true)
     ON CONFLICT (forge, repo_id) DO UPDATE SET repo = EXCLUDED.repo, held = true`,
    [forge, repoId, repo],
  );
}

/** Whether a pull request of the repository with this immutable id was ever seen, under any name. */
export async function isRepoIdKnown(
  db: Queryable,
  forge: string,
  repoId: string,
): Promise<boolean> {
  const known = await db.query(`SELECT 1 FROM repo_name WHERE forge = $1 AND repo_id = $2`, [
    forge,
    repoId,
  ]);
  return known.rowCount > 0;
}

/** The key of a repository in `job.repo_key` and `poll_cursor`: its name, forge-qualified as in its thread keys. */
export function repoKeyIn(forge: string, repo: string): string {
  return forge === "" ? repo : `${repo}@${forge}`;
}

/**
 * Moves a poll cursor to the new name of its repository. If the new name has
 * one already, both are dropped: neither is known to hold everything the
 * other saw. The next poll is then a first pass, which repeats nothing,
 * because every delivery is recorded once.
 */
async function moveCursor(tx: Queryable, from: string, to: string): Promise<void> {
  if (from === to) return;
  const old = await tx.query<{ cursor: unknown; revision: string }>(
    `DELETE FROM poll_cursor WHERE repo_key = $1 RETURNING cursor, revision::text AS revision`,
    [from],
  );
  const row = old.rows[0];
  if (row === undefined) return;
  // An insert, not an update of the key: it waits for a poll that is storing the new name right now.
  const moved = await tx.query(
    `INSERT INTO poll_cursor (repo_key, cursor, revision) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (repo_key) DO NOTHING`,
    [to, JSON.stringify(row.cursor), row.revision],
  );
  if (moved.rowCount === 0) await tx.query(`DELETE FROM poll_cursor WHERE repo_key = $1`, [to]);
}

/** Lists the pause of `owner` under `to` instead of `from`. */
async function movePause(tx: Queryable, owner: Owner, from: string, to: string): Promise<void> {
  const { forge, repoId } = owner;
  // A pause without an id applied to whatever had the name: until now, this
  // repository. Where a repository on another code host has the same name it
  // applied to both, so that one keeps it and this one gets its own.
  const shared = await tx.query(
    `SELECT 1 FROM repo_name WHERE held AND repo = $1 AND forge <> $2
     UNION ALL SELECT 1 FROM thread WHERE repo = $1 AND forge <> $2 AND repo_id IS NULL LIMIT 1`,
    [from, forge],
  );
  if (shared.rowCount > 0) {
    await tx.query(
      `INSERT INTO breaker (scope, scope_id, reason, opened_at, until, next_probe_at, detail, forge, repo_id)
       SELECT scope, $2, reason, opened_at, until, next_probe_at, detail, $3, $4
       FROM breaker WHERE scope = 'repo' AND scope_id = $1 AND repo_id IS NULL
       ON CONFLICT (scope, scope_id) DO UPDATE
         SET reason = EXCLUDED.reason, opened_at = EXCLUDED.opened_at, until = EXCLUDED.until,
             next_probe_at = EXCLUDED.next_probe_at, detail = EXCLUDED.detail
         WHERE coalesce(EXCLUDED.until, 'infinity') > coalesce(breaker.until, 'infinity')`,
      [from, idScope(owner), forge, repoId],
    );
  } else {
    await tx.query(
      `UPDATE breaker SET forge = $2, repo_id = $3
       WHERE scope = 'repo' AND scope_id = $1 AND repo_id IS NULL`,
      [from, forge, repoId],
    );
  }
  // One pause can be listed under a name. If another is there already, this one
  // is listed under the id; it applies all the same.
  for (const source of new Set([from, idScope(owner)])) {
    await tx.query(
      `UPDATE breaker SET scope_id = $2
       WHERE scope = 'repo' AND scope_id = $1 AND forge = $3 AND repo_id = $4
         AND NOT EXISTS (SELECT 1 FROM breaker WHERE scope = 'repo' AND scope_id = $2)`,
      [source, to, forge, repoId],
    );
  }
  if (from !== to) await shelvePause(tx, owner, from);
}

/**
 * Lists the pause of `owner` under its id if it is still listed under `name`,
 * which it no longer has. Of two pauses of one repository the one that lasts
 * longer is kept.
 */
async function shelvePause(tx: Queryable, owner: Owner, name: string): Promise<void> {
  const id = idScope(owner);
  if (name === id) return;
  const params = [name, id, owner.forge, owner.repoId];
  await tx.query(
    `DELETE FROM breaker a USING breaker b
     WHERE a.scope = 'repo' AND b.scope = 'repo'
       AND a.forge = $3 AND a.repo_id = $4 AND b.forge = $3 AND b.repo_id = $4
       AND ((a.scope_id = $1 AND b.scope_id = $2
             AND coalesce(a.until, 'infinity') <= coalesce(b.until, 'infinity'))
         OR (a.scope_id = $2 AND b.scope_id = $1
             AND coalesce(a.until, 'infinity') < coalesce(b.until, 'infinity')))`,
    params,
  );
  await tx.query(
    `UPDATE breaker SET scope_id = $2
     WHERE scope = 'repo' AND scope_id = $1 AND forge = $3 AND repo_id = $4`,
    params,
  );
}
