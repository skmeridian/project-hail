/**
 * Preserved work: the patch captured from an interrupted agent run.
 *
 * Invariant protected here: paid work is never lost and never misapplied. A
 * patch is stored with the head it was made on, the base it applies to and a
 * digest of its bytes; it is offered to a later run only when the digest
 * still matches and the pull request has not moved away from that head; and
 * it is handed to exactly one later run.
 *
 * Capturing the patch from a workspace is the workspace module's job. This
 * file is the record, the store interface and its Postgres implementation.
 */
import { createHash } from "node:crypto";

import type { FencedStoreOptions, WriteFence } from "./ownershipFence.js";
import { ThreadRenamedError } from "./threadNames.js";
import type { PreservedWork } from "./types.js";
import type { Queryable, TransactionalDb } from "./usageStore.js";

/** A stored patch: the public record plus what is needed to apply it safely. */
export interface PreservedWorkEntry extends PreservedWork {
  /** The commit the patch applies to. */
  readonly baseSha: string;
  /** SHA-256 of the patch bytes, lowercase hex. */
  readonly sha256: string;
  /** When a later run took the patch; `null` while it is still on offer. */
  readonly takenAt: Date | null;
  /** The run that took it. */
  readonly takenBy: string | null;
}

/** What the host supplies when it captures a patch. */
export interface NewPreservedWork {
  readonly id: string;
  readonly threadKey: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly runId: string;
  readonly patch: Uint8Array;
  readonly createdAt: Date;
}

/** Largest patch that is stored, in bytes, unless configured otherwise. */
export const DEFAULT_MAX_PATCH_BYTES = 5 * 1024 * 1024;

/**
 * Begins the run id of a stored patch that holds how an agent settled a
 * conflict with the base branch. Such a patch is for a person to read: it is
 * the difference to git's own merge with the conflict markers in it, so it
 * applies to no commit.
 */
export const SETTLED_CONFLICT_RUN = "conflict:";

/** Whether a stored patch holds a settled conflict, see {@link SETTLED_CONFLICT_RUN}. */
export const isSettledConflict = ({ runId }: Pick<PreservedWork, "runId">): boolean =>
  runId.startsWith(SETTLED_CONFLICT_RUN);

/** SHA-256 of some bytes, lowercase hex. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Store of preserved work.
 *
 * Invariants every implementation keeps:
 * - `save` is idempotent per run: a second save for the same run changes
 *   nothing and returns the entry already stored.
 * - A run whose repository was renamed meanwhile still names the old key. Its
 *   patch is stored under the key its pull request has now.
 * - `take` hands an entry to exactly one run, however many ask at once.
 * - `read` returns the patch only when its digest matches; a damaged patch
 *   is reported as absent, never returned.
 */
export interface ArtifactStore {
  /** Stores a patch. Returns the stored entry (the earlier one if the run already saved). */
  save(work: NewPreservedWork): Promise<PreservedWorkEntry>;
  /** The newest patch of a thread that no run has taken yet, or `null`. Never a settled conflict. */
  latestOpen(threadKey: string): Promise<PreservedWorkEntry | null>;
  /** The newest untaken patch for a thread made against exactly `baseSha`, or `null`. */
  latestOpenOn(threadKey: string, baseSha: string): Promise<PreservedWorkEntry | null>;
  /** The entry by id, including taken entries; callers still validate its owner and base. */
  entry(id: string): Promise<PreservedWorkEntry | null>;
  /** The patch bytes, or `null` when the entry is missing or fails its digest check. */
  read(id: string): Promise<Uint8Array | null>;
  /** Marks an entry as taken by a run. Returns `false` if it was already taken or is missing. */
  take(id: string, runId: string, at: Date): Promise<boolean>;
}

/** Whether a preserved patch may be offered to a run, and why not. */
export type PreservedWorkCheck =
  | { readonly usable: true }
  | { readonly usable: false; readonly reason: "taken" | "head-moved" | "too-large" };

/**
 * Decides whether a preserved patch may be offered to the next run. It must
 * not have been taken, must not exceed the size cap, and the pull request's
 * head must still be the head the patch was made on, or a descendant of it.
 * Unknown ancestry counts as moved: a patch is never applied on a guess.
 */
export function checkPreservedWork(
  work: PreservedWorkEntry,
  current: { readonly headSha: string; readonly descendsFromWorkHead: boolean | undefined },
  maxBytes: number = DEFAULT_MAX_PATCH_BYTES,
): PreservedWorkCheck {
  if (work.takenAt !== null) return { usable: false, reason: "taken" };
  if (work.bytes > maxBytes) return { usable: false, reason: "too-large" };
  if (current.headSha !== work.headSha && current.descendsFromWorkHead !== true) {
    return { usable: false, reason: "head-moved" };
  }
  return { usable: true };
}

const COLUMNS =
  "id, thread_key, head_sha, base_sha, run_id, bytes::float8 AS bytes, sha256, created_at, taken_at, taken_by";

function toEntry(row: Record<string, unknown>): PreservedWorkEntry {
  const date = (value: unknown): Date | null => (value instanceof Date ? value : null);
  return {
    id: String(row["id"]),
    threadKey: String(row["thread_key"]),
    headSha: String(row["head_sha"]),
    baseSha: String(row["base_sha"]),
    runId: String(row["run_id"]),
    bytes: Number(row["bytes"]),
    sha256: String(row["sha256"]),
    createdAt: date(row["created_at"]) ?? new Date(0),
    takenAt: date(row["taken_at"]),
    takenBy: typeof row["taken_by"] === "string" ? row["taken_by"] : null,
  };
}

/**
 * Asks the fence for a patch's thread and returns the key to store it under.
 *
 * A rename stops the job that was running, and that is just when its work
 * is saved: under the old key, which the fence refuses from then on. The
 * thread that had the key is found by it. The fence then decides, from the
 * thread's immutable repository id, whether it is the leased repository's, so
 * a patch never reaches the repository that took the old name.
 */
async function fencedKey(tx: Queryable, fence: WriteFence, threadKey: string): Promise<string> {
  try {
    await fence(tx, threadKey);
    return threadKey;
  } catch (renamed) {
    if (!(renamed instanceof ThreadRenamedError)) throw renamed;
    const had = await tx.query(
      `SELECT thread_key, repo_id FROM thread
        WHERE former_keys @> ARRAY[$1]::text[] AND repo_id IS NOT NULL FOR KEY SHARE`,
      [threadKey],
    );
    for (const row of had.rows) {
      try {
        await fence(tx, threadKey, String(row["repo_id"]));
        return String(row["thread_key"]);
      } catch (error) {
        if (!(error instanceof ThreadRenamedError)) throw error;
      }
    }
    throw renamed;
  }
}

/** The newest entries, at most `limit`, of one thread or of all. For an operator's list; reads no patch. */
export async function listPreservedWork(
  db: Queryable,
  threadKey: string | null,
  limit: number,
): Promise<PreservedWorkEntry[]> {
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM preserved_work WHERE $1::text IS NULL OR thread_key = $1
      ORDER BY created_at DESC, id DESC LIMIT $2`,
    [threadKey, limit],
  );
  return rows.map(toEntry);
}

/**
 * One entry with its patch, or null when there is none. `patch` is null when
 * the stored bytes do not have the recorded digest: damaged work is never returned.
 */
export async function readPreservedWork(
  db: Queryable,
  id: string,
): Promise<{ readonly entry: PreservedWorkEntry; readonly patch: Uint8Array | null } | null> {
  const { rows } = await db.query(`SELECT ${COLUMNS}, patch FROM preserved_work WHERE id = $1`, [
    id,
  ]);
  const row = rows[0];
  if (row === undefined) return null;
  const entry = toEntry(row);
  const patch = row["patch"];
  const intact = patch instanceof Uint8Array && sha256Hex(patch) === entry.sha256;
  return { entry, patch: intact ? new Uint8Array(patch) : null };
}

/**
 * Builds the preserved-work store over a database connection. Requires
 * `migrations/112_artifacts.sql`. `save` and `take` run behind the ownership
 * fence. Old entries go by age with the other tables (`retention.ts`).
 */
export function createArtifactStore(
  db: TransactionalDb,
  { fence }: FencedStoreOptions,
): ArtifactStore {
  return {
    async save(work: NewPreservedWork): Promise<PreservedWorkEntry> {
      return db.transaction(async (tx) => {
        const threadKey = await fencedKey(tx, fence, work.threadKey);
        await tx.query(
          `INSERT INTO preserved_work
           (id, thread_key, head_sha, base_sha, run_id, bytes, sha256, patch, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT DO NOTHING`,
          [
            work.id,
            threadKey,
            work.headSha,
            work.baseSha,
            work.runId,
            work.patch.byteLength,
            sha256Hex(work.patch),
            Buffer.from(work.patch),
            work.createdAt,
          ],
        );
        const stored = await tx.query(`SELECT ${COLUMNS} FROM preserved_work WHERE run_id = $1`, [
          work.runId,
        ]);
        const row = stored.rows[0];
        if (row === undefined) throw new Error(`preserved work ${work.id} could not be stored`);
        return toEntry(row);
      });
    },

    async latestOpen(threadKey: string): Promise<PreservedWorkEntry | null> {
      const result = await db.query(
        `SELECT ${COLUMNS} FROM preserved_work
          WHERE thread_key = $1 AND taken_at IS NULL AND NOT starts_with(run_id, $2)
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [threadKey, SETTLED_CONFLICT_RUN],
      );
      const row = result.rows[0];
      return row === undefined ? null : toEntry(row);
    },

    async latestOpenOn(threadKey: string, baseSha: string): Promise<PreservedWorkEntry | null> {
      const result = await db.query(
        `SELECT ${COLUMNS} FROM preserved_work
          WHERE thread_key = $1 AND base_sha = $2 AND taken_at IS NULL AND NOT starts_with(run_id, $3)
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [threadKey, baseSha, SETTLED_CONFLICT_RUN],
      );
      const row = result.rows[0];
      return row === undefined ? null : toEntry(row);
    },

    async entry(id: string): Promise<PreservedWorkEntry | null> {
      const result = await db.query(`SELECT ${COLUMNS} FROM preserved_work WHERE id = $1`, [id]);
      const row = result.rows[0];
      return row === undefined ? null : toEntry(row);
    },

    async read(id: string): Promise<Uint8Array | null> {
      return (await readPreservedWork(db, id))?.patch ?? null;
    },

    async take(id: string, runId: string, at: Date): Promise<boolean> {
      return db.transaction(async (tx) => {
        const found = await tx.query(`SELECT thread_key FROM preserved_work WHERE id = $1`, [id]);
        const row = found.rows[0];
        if (row === undefined) return false;
        await fence(tx, String(row["thread_key"]));
        const result = await tx.query(
          `UPDATE preserved_work SET taken_at = $3, taken_by = $2
          WHERE id = $1 AND taken_at IS NULL`,
          [id, runId, at],
        );
        return result.rowCount === 1;
      });
    },
  };
}
