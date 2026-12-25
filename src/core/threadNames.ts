/** The one database capability needed here; a connection, a transaction and a driver pool all satisfy it. */
export interface NameDb {
  query(text: string, values: string[]): Promise<{ rows: unknown[] }>;
}

/** What a pull request and its repository are called today. */
export interface CurrentThread {
  readonly threadKey: string;
  readonly repo: string;
  /** The forge instance; empty for the default one. */
  readonly forge: string;
  /** The code host's immutable repository id, or null when it reports none. */
  readonly repoId: string | null;
}

/**
 * Finds a thread by the key it has now, or else by one it had before a
 * rename: a job that was running during the rename still uses the old key.
 *
 * A thread that has the key now always wins. So when another repository has
 * taken the old name AND its pull request of the same number has been seen,
 * the old key means that one.
 *
 * @returns null when no thread has or had the key.
 */
export async function currentThread(db: NameDb, threadKey: string): Promise<CurrentThread | null> {
  const result = await db.query(
    `SELECT thread_key, repo, forge, repo_id FROM thread
     WHERE thread_key = $1 OR former_keys @> ARRAY[$1]::text[]
     ORDER BY (thread_key = $1) DESC, updated_at DESC LIMIT 1`,
    [threadKey],
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    threadKey: String(row["thread_key"]),
    repo: String(row["repo"]),
    forge: String(row["forge"]),
    repoId: typeof row["repo_id"] === "string" ? row["repo_id"] : null,
  };
}
