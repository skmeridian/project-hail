import { storable } from "../util/storable.js";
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

/** The largest patch that is stored for a person. A larger one is left out, never cut. */
export const MAX_SHADOW_PATCH_BYTES = 5 * 1024 * 1024;

/** How many patches a pull request keeps, whatever head they build on. */
export const SHADOW_PATCHES_KEPT = 3;

/** How many files a stored patch names beside its text. */
export const MAX_SHADOW_FILES = 500;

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

/** One file of a stored change. The counts are null for a binary file. */
export interface ShadowFile {
  /** Untrusted text. */
  readonly path: string;
  readonly added: number | null;
  readonly deleted: number | null;
}

/** What a commit changes against the head on the code host, for a person to read. */
export interface ShadowChange {
  readonly files: readonly ShadowFile[];
  /** Null when it is over {@link MAX_SHADOW_PATCH_BYTES}. */
  readonly patch: Uint8Array | null;
}

/** Keeps the commits of shadow mode, so that a later step can look at them. */
export interface ShadowCommitStore {
  /**
   * Stores a commit; storing it twice changes nothing. Commits of the thread
   * that build on another remote head are removed: that head was left. Of the
   * others the newest {@link SHADOW_COMMITS_KEPT} stay, and any that a job
   * which has not ended names.
   *
   * `change` is stored beside the commit and outlives it: the newest
   * {@link SHADOW_PATCHES_KEPT} stay until the pull request has been closed
   * for `retention.shadow_patches`. The loop reads only the names of its files, and does without them, so the commit
   * is stored without one when `change` is null.
   *
   * The caller has scanned the commit for secrets and applied the push policy.
   *
   * @throws when the repository is not in shadow mode, or the bundle or the patch is too large.
   */
  save(
    threadKey: string,
    commit: ShadowCommit,
    change: ShadowChange | null,
    at: Date,
  ): Promise<void>;
  /** The commit, or null when it is gone, damaged, or the repository is live now. */
  read(threadKey: string, headSha: string): Promise<ShadowCommit | null>;
}

/**
 * Shadow commits on Postgres. Requires `migrations/170_shadow_commit.sql`
 * and `171_shadow_commit_patch.sql`. Writes run behind the ownership fence. The
 * commits of a pull request go when it is seen closed
 * (`PgThreadStore.setClosed`), and by age; its patches go by age after that
 * (`retention.ts`).
 */
export class PgShadowCommitStore implements ShadowCommitStore {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  async save(
    threadKey: string,
    commit: ShadowCommit,
    change: ShadowChange | null,
    at: Date,
  ): Promise<void> {
    const { headSha, parentSha, remoteSha, bundle } = commit;
    if (bundle.byteLength > MAX_SHADOW_BUNDLE_BYTES) {
      throw new RangeError("the bundle of a shadow commit is too large to store");
    }
    const patch = change?.patch ?? null;
    if (patch !== null && patch.byteLength > MAX_SHADOW_PATCH_BYTES) {
      throw new RangeError("the patch of a shadow commit is too large to store");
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
      if (change === null) return;
      const named = change.files
        .slice(0, MAX_SHADOW_FILES)
        .map((file) => ({ ...file, path: storable(file.path) }));
      await tx.query(
        `INSERT INTO shadow_patch (thread_key, head_sha, parent_sha, remote_sha,
                                   files, file_count, patch, sha256, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
         ON CONFLICT (thread_key, head_sha) DO NOTHING`,
        [
          ...[threadKey, headSha, parentSha, remoteSha],
          ...[JSON.stringify(named), change.files.length],
          ...[patch, patch === null ? null : sha256Hex(patch), at],
        ],
      );
      await tx.query(
        `DELETE FROM shadow_patch
          WHERE thread_key = $1 AND head_sha <> $2
            AND head_sha NOT IN (SELECT head_sha FROM shadow_patch WHERE thread_key = $1
                                 ORDER BY created_at DESC, head_sha LIMIT $3)`,
        [threadKey, headSha, SHADOW_PATCHES_KEPT],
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

/** The patch of one stored commit, for a person. */
export type ShadowPatch =
  | { readonly kind: "patch"; readonly remoteSha: string; readonly patch: Uint8Array }
  /** `none`: nothing is stored. `too-large`: only its files are. `damaged`: the digest does not match. */
  | { readonly kind: "none" | "too-large" | "damaged" };

/**
 * The names of all files that a stored commit changes against `remoteSha`, or
 * null when they are not all on record.
 */
export async function readShadowFiles(
  db: Pick<Db, "query">,
  threadKey: string,
  headSha: string,
  remoteSha: string,
): Promise<readonly string[] | null> {
  const { rows } = await db.query<{ files: readonly ShadowFile[]; file_count: number }>(
    `SELECT files, file_count FROM shadow_patch
      WHERE thread_key = $1 AND head_sha = $2 AND remote_sha = $3`,
    [threadKey, headSha, remoteSha],
  );
  const [row] = rows;
  return row?.files.length === row?.file_count
    ? (row?.files.map(({ path }) => path) ?? null)
    : null;
}

/** Reads a stored patch, also of a repository that is live now: it only ever goes to a person. */
export async function readShadowPatch(
  db: Pick<Db, "query">,
  threadKey: string,
  headSha: string,
): Promise<ShadowPatch> {
  const { rows } = await db.query<{
    readonly remote_sha: string;
    readonly patch: Uint8Array | null;
    readonly sha256: string | null;
  }>("SELECT remote_sha, patch, sha256 FROM shadow_patch WHERE thread_key = $1 AND head_sha = $2", [
    threadKey,
    headSha,
  ]);
  const [row] = rows;
  if (row === undefined) return { kind: "none" };
  if (row.patch === null) return { kind: "too-large" };
  if (sha256Hex(row.patch) !== row.sha256) return { kind: "damaged" };
  return { kind: "patch", remoteSha: row.remote_sha, patch: new Uint8Array(row.patch) };
}
