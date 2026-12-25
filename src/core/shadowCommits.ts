import { sha256Hex } from "./artifacts.js";
import type { Db } from "./db.js";
import { writeState } from "./stateRows.js";
import type { StateStoreOptions } from "./stateRows.js";

/** The largest bundle that is stored. A larger one is refused, never cut. */
export const MAX_SHADOW_BUNDLE_BYTES = 5 * 1024 * 1024;

/**
 * How many commits a pull request keeps. Each bundle holds everything the code
 * host does not have, so an older one adds nothing to a newer one.
 */
export const SHADOW_COMMITS_KEPT = 3;

/**
 * SQL: a job that has not ended names this row's commit, so a round still
 * needs it. It looks for the id anywhere in the payload: a field that is
 * renamed must not cost a round its commit.
 */
export const SHADOW_COMMIT_NEEDED = `EXISTS (
  SELECT 1 FROM job j
  WHERE j.thread_key = shadow_commit.thread_key AND j.state IN ('queued', 'claimed')
    AND strpos(j.payload::text, shadow_commit.head_sha) > 0)`;

/** A commit made in shadow mode, with the objects the code host does not have. */
export interface ShadowCommit {
  /** The commit a push would have sent. */
  readonly headSha: string;
  /** Its first parent. */
  readonly parentSha: string;
  /** The head on the code host that the commit builds on. */
  readonly remoteSha: string;
  /** A git bundle of what `remoteSha` does not reach. */
  readonly bundle: Uint8Array;
}

/** Keeps the commits of shadow mode, so that a later step can look at them. */
export interface ShadowCommitStore {
  /**
   * Stores a commit; storing it twice changes nothing. Commits of the thread
   * that build on another remote head are removed: that head was left. Of the
   * others the newest {@link SHADOW_COMMITS_KEPT} stay, and any that a job
   * which has not ended names.
   * The caller has scanned the commit for secrets and applied the push policy.
   *
   * @throws when the repository is not in shadow mode or the bundle is too large.
   */
  save(threadKey: string, commit: ShadowCommit, at: Date): Promise<void>;
  /** The commit, or null when it is gone, damaged, or the repository is live now. */
  read(threadKey: string, headSha: string): Promise<ShadowCommit | null>;
}

/**
 * Shadow commits on Postgres. Requires `migrations/170_shadow_commit.sql`.
 * Writes run behind the ownership fence. The rows of a pull request go when it
 * is seen closed (`PgThreadStore.setClosed`), and by age (`retention.ts`).
 */
export class PgShadowCommitStore implements ShadowCommitStore {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  async save(threadKey: string, commit: ShadowCommit, at: Date): Promise<void> {
    const { headSha, parentSha, remoteSha, bundle } = commit;
    if (bundle.byteLength > MAX_SHADOW_BUNDLE_BYTES) {
      throw new RangeError("the bundle of a shadow commit is too large to store");
    }
    await writeState(this.db, this.options, threadKey, "replay-safe", async (tx, shadow) => {
      if (!shadow) throw new Error("a live repository stores no shadow commit");
      await tx.query(`DELETE FROM shadow_commit WHERE thread_key = $1 AND remote_sha <> $2`, [
        threadKey,
        remoteSha,
      ]);
      await tx.query(
        `INSERT INTO shadow_commit
           (thread_key, head_sha, parent_sha, remote_sha, sha256, bundle, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (thread_key, head_sha) DO NOTHING`,
        [threadKey, headSha, parentSha, remoteSha, sha256Hex(bundle), bundle, at],
      );
      await tx.query(
        `DELETE FROM shadow_commit
          WHERE thread_key = $1 AND head_sha <> $2 AND NOT ${SHADOW_COMMIT_NEEDED}
            AND head_sha NOT IN (SELECT head_sha FROM shadow_commit WHERE thread_key = $1
                                 ORDER BY created_at DESC, head_sha LIMIT $3)`,
        [threadKey, headSha, SHADOW_COMMITS_KEPT],
      );
    });
  }

  async read(threadKey: string, headSha: string): Promise<ShadowCommit | null> {
    if (!this.options.isShadow(threadKey)) return null;
    const found = await this.db.query<{
      readonly parent_sha: string;
      readonly remote_sha: string;
      readonly sha256: string;
      readonly bundle: Uint8Array;
    }>(
      `SELECT parent_sha, remote_sha, sha256, bundle FROM shadow_commit
        WHERE thread_key = $1 AND head_sha = $2`,
      [threadKey, headSha],
    );
    const row = found.rows[0];
    if (row === undefined || sha256Hex(row.bundle) !== row.sha256) return null;
    return {
      headSha,
      parentSha: row.parent_sha,
      remoteSha: row.remote_sha,
      bundle: new Uint8Array(row.bundle),
    };
  }
}
