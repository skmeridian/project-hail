import type { ClassifiedError } from "./types.js";

/**
 * The thread has another key since its repository was renamed. The rename took
 * the job's lease and queued it again under the new key, so the job that gets
 * this error stops and writes nothing more.
 */
export class ThreadRenamedError extends Error implements ClassifiedError {
  readonly retryClass = "lease-lost" as const;
  constructor() {
    super("the thread key belongs to another thread since a rename");
    this.name = "ThreadRenamedError";
  }
}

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

/**
 * Refuses a write under a key whose thread is not the leased repository's,
 * and holds the key until the caller's transaction ends: a rename waits for
 * the write, or the write finds that the rename came first.
 *
 * `repoId` is the immutable id the work holds its lease on. Names say nothing
 * here: after a rename another repository can have the old one, and a job of
 * each may be running under the same key. Refused are a key that another
 * repository has, and a key that this repository's thread lost. A thread
 * whose id is not known yet cannot be told apart and passes.
 *
 * @throws {ThreadRenamedError}
 */
export async function holdThreadKey(
  tx: { query(text: string, params: readonly string[]): Promise<{ rows: readonly unknown[] }> },
  threadKey: string,
  repoId: string,
): Promise<void> {
  const own = await tx.query(`SELECT repo_id FROM thread WHERE thread_key = $1 FOR KEY SHARE`, [
    threadKey,
  ]);
  const row = own.rows[0] as { readonly repo_id?: string | null } | undefined;
  if (row !== undefined) {
    if (row.repo_id != null && row.repo_id !== repoId) throw new ThreadRenamedError();
    return;
  }
  const lost = await tx.query(
    `SELECT 1 FROM thread WHERE former_keys @> ARRAY[$1]::text[] AND repo_id = $2 LIMIT 1`,
    [threadKey, repoId],
  );
  if (lost.rows.length > 0) throw new ThreadRenamedError();
}
