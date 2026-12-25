import { randomUUID } from "node:crypto";

import { rekeyBreaker } from "./breakerStore.js";
import type { Db, Queryable } from "./db.js";
import { moveJobs } from "./jobRename.js";
import { fencedWrite } from "./ownershipFence.js";
import type { FencedStoreOptions, WriteFence } from "./ownershipFence.js";
import { idScope, seeRepoName } from "./repoNames.js";
import { rekeyState } from "./stateRows.js";
import type { PhaseGuard, Thread, ThreadFilter, ThreadPhase, ThreadStore } from "./types.js";
import { moveRepoUsage, rekeyUsage } from "./usageStore.js";

const COLUMNS = `thread_key, repo, pr, cycle, phase, head_sha, repo_id, updated_at`;

interface ThreadRow {
  readonly thread_key: string;
  readonly repo: string;
  readonly pr: number;
  readonly cycle: number;
  readonly phase: string;
  readonly head_sha: string | null;
  readonly repo_id: string | null;
  readonly updated_at: Date;
}

const PHASES: readonly string[] = [
  "idle",
  "fixing",
  "internal-review",
  "external-review",
  "blocked",
  "done",
];

/**
 * Narrows a stored phase. A phase this version does not know (written by a
 * newer version during a rolling upgrade) reads as `idle`: the phase is a
 * cache and a hint, so the safe reading is "nothing assumed".
 */
export function toThreadPhase(value: string): ThreadPhase {
  return PHASES.includes(value) ? (value as ThreadPhase) : "idle";
}

function toThread(row: ThreadRow): Thread {
  return {
    threadKey: row.thread_key,
    repo: row.repo,
    pr: row.pr,
    cycle: row.cycle,
    phase: toThreadPhase(row.phase),
    headSha: row.head_sha,
    repoId: row.repo_id,
    updatedAt: row.updated_at,
  };
}

/** {@link ThreadStore} plus handing a round back. */
export interface ThreadStoreExt extends ThreadStore {
  /**
   * Gives a round back: sets `cycle` to `cycle - 1` only if it is still
   * `cycle`. Used when the round that {@link ThreadStore.beginCycle} started
   * produced nothing (the run failed, hung or was superseded), so it does not
   * count against the round limit. Compare-and-set: if anything moved the
   * cycle in the meantime nothing changes. @returns whether it applied.
   */
  handBackCycle(threadKey: string, cycle: number): Promise<boolean>;
}

/**
 * Per-thread state on Postgres. Every write that could race is one
 * compare-and-set statement, so two workers acting on stale reads cannot
 * both win, and replaying a statement after a lost connection cannot apply
 * it twice (the second run no longer matches and reports "not applied").
 * Every write runs behind the ownership fence, in the fence's transaction.
 */
export class PgThreadStore implements ThreadStoreExt {
  private readonly fence: WriteFence;

  constructor(
    private readonly db: Db,
    options: FencedStoreOptions,
  ) {
    this.fence = options.fence;
  }

  async get(threadKey: string): Promise<Thread | null> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<ThreadRow>(`SELECT ${COLUMNS} FROM thread WHERE thread_key = $1`, [threadKey]),
    );
    const row = result.rows[0];
    return row === undefined ? null : toThread(row);
  }

  /**
   * The first writer creates the row; everyone gets the stored row, never
   * their own arguments. With a `repoId`, a row that has the same forge,
   * repository id and pull request number under another key is the same
   * thread after a rename or transfer: it is re-keyed, together with its
   * waits, holds, effects, budgets, usage, pauses, preserved work, consent,
   * verdicts and jobs, in one transaction; a job running under the old key is
   * stopped and queued again. A row under `threadKey` that is another
   * repository's gives the key up first ({@link stepAside}).
   * The fence is asked for `threadKey`: both keys name one repository, and the
   * old name may no longer resolve to it.
   */
  async ensure(threadKey: string, repo: string, pr: number, repoId?: string): Promise<Thread> {
    if (repoId === undefined) return this.ensureByKey(threadKey, repo, pr);
    const forge = forgeOf(threadKey);
    const settle = async (tx: Queryable): Promise<Thread> => {
      // Callers that name the same identity take turns, so two of them
      // cannot both create the thread or both re-key it.
      await tx.query(`SELECT pg_advisory_xact_lock($1, hashtext($2))`, [
        THREAD_LOCK_SPACE,
        JSON.stringify([forge, repoId, pr]),
      ]);
      const byKey = await tx.query<ThreadRow>(
        `SELECT ${COLUMNS} FROM thread WHERE thread_key = $1 FOR UPDATE`,
        [threadKey],
      );
      const known = byKey.rows[0];
      if (known !== undefined) {
        if (known.repo_id === repoId) return toThread(known);
        if (known.repo_id !== null) {
          await stepAside(tx, known, known.repo_id);
          return this.moveOrCreate(tx, threadKey, repo, pr, repoId);
        }
        // A row from before the adapter reported ids learns its identity,
        // unless another row already holds it.
        const learned = await tx.query<ThreadRow>(
          `UPDATE thread SET repo_id = $2
             WHERE thread_key = $1 AND pr = $4
               AND NOT EXISTS (SELECT 1 FROM thread WHERE forge = $3 AND repo_id = $2 AND pr = $4)
             RETURNING ${COLUMNS}`,
          [threadKey, repoId, forge, pr],
        );
        if (learned.rowCount > 0) await seeRepoName(tx, forge, repoId, repo);
        return toThread(learned.rows[0] ?? known);
      }
      return this.moveOrCreate(tx, threadKey, repo, pr, repoId);
    };
    return fencedWrite(this.db, this.fence, threadKey, "replay-safe", settle, repoId);
  }

  /**
   * Gives a key to the repository that has the name now, if a rename left it
   * with another thread or left this pull request's thread under another key.
   * A thread without an id learns it, so that a later rename can be followed.
   * Creates nothing. A worker calls it when it starts a job, before the
   * handler writes anything: until then the fence refuses writes under the key.
   */
  async settleKey(threadKey: string, repo: string, pr: number, repoId: string): Promise<void> {
    const unsettled = await this.db.query(
      `SELECT 1 FROM thread
       WHERE (thread_key = $1 AND repo_id IS DISTINCT FROM $2)
          OR (forge = $3 AND repo_id = $2 AND pr = $4 AND thread_key <> $1) LIMIT 1`,
      [threadKey, repoId, forgeOf(threadKey), pr],
    );
    if (unsettled.rowCount > 0) await this.ensure(threadKey, repo, pr, repoId);
  }

  /** The thread of this identity under a key that no other thread has: re-keyed, or new. */
  private async moveOrCreate(
    tx: Queryable,
    threadKey: string,
    repo: string,
    pr: number,
    repoId: string,
  ): Promise<Thread> {
    const forge = forgeOf(threadKey);
    const renamed = await tx.query<{ thread_key: string }>(
      `SELECT thread_key FROM thread WHERE forge = $1 AND repo_id = $2 AND pr = $3 FOR UPDATE`,
      [forge, repoId, pr],
    );
    const old = renamed.rows[0]?.thread_key;
    if (old !== undefined) return toThread(await rekey(tx, old, threadKey, repo));
    const created = await tx.query<ThreadRow>(
      `INSERT INTO thread (thread_key, repo, pr, forge, repo_id) VALUES ($1, $2, $3, $4, $5)
         RETURNING ${COLUMNS}`,
      [threadKey, repo, pr, forge, repoId],
    );
    const row = created.rows[0];
    if (row === undefined) throw new Error("thread: the new row was not returned");
    // The first thing seen after a rename may be a new pull request.
    await moveRepoUsage(tx, threadKey, repo);
    await seeRepoName(tx, forge, repoId, repo);
    return toThread(row);
  }

  private write<T>(
    threadKey: string,
    fn: (tx: Queryable, attempt: number) => Promise<T>,
  ): Promise<T> {
    return fencedWrite(this.db, this.fence, threadKey, "replay-safe", fn);
  }

  private async ensureByKey(threadKey: string, repo: string, pr: number): Promise<Thread> {
    const result = await this.write(threadKey, (tx) =>
      tx.query<ThreadRow>(
        `WITH created AS (
           INSERT INTO thread (thread_key, repo, pr, forge) VALUES ($1, $2, $3, $4)
           ON CONFLICT (thread_key) DO NOTHING
           RETURNING ${COLUMNS}
         )
         SELECT ${COLUMNS} FROM created
         UNION ALL
         SELECT ${COLUMNS} FROM thread WHERE thread_key = $1
         LIMIT 1`,
        [threadKey, repo, pr, forgeOf(threadKey)],
      ),
    );
    const row = result.rows[0];
    if (row !== undefined) return toThread(row);
    // Another writer created the row after this statement's snapshot.
    const stored = await this.get(threadKey);
    if (stored === null) throw new Error("thread vanished while it was being created");
    return stored;
  }

  /**
   * Each call carries its own id, stored with the write. When the answer is
   * lost and the call is sent again, the second run matches nothing; it then
   * reports the stored result if the row still shows this call's write, so
   * the caller is not told "not applied" about a round it did begin.
   */
  async beginCycle(threadKey: string, expectedCycle: number): Promise<number | null> {
    const op = randomUUID();
    return this.write(threadKey, async (tx, attempt) => {
      const result = await tx.query<{ cycle: number }>(
        `UPDATE thread SET cycle = cycle + 1, cycle_op = $3, updated_at = now()
         WHERE thread_key = $1 AND cycle = $2
         RETURNING cycle`,
        [threadKey, expectedCycle, op],
      );
      const moved = result.rows[0]?.cycle;
      if (moved !== undefined) return moved;
      return attempt === 1 ? null : cycleWrittenBy(tx, threadKey, op);
    });
  }

  async handBackCycle(threadKey: string, cycle: number): Promise<boolean> {
    if (cycle <= 0) return false;
    const op = randomUUID();
    return this.write(threadKey, async (tx, attempt) => {
      const result = await tx.query(
        `UPDATE thread SET cycle = cycle - 1, cycle_op = $3, updated_at = now()
         WHERE thread_key = $1 AND cycle = $2`,
        [threadKey, cycle, op],
      );
      if (result.rowCount > 0) return true;
      return attempt > 1 && (await cycleWrittenBy(tx, threadKey, op)) !== null;
    });
  }

  async setPhase(threadKey: string, phase: ThreadPhase, guard: PhaseGuard = {}): Promise<boolean> {
    const result = await this.write(threadKey, (tx) =>
      tx.query(
        `UPDATE thread SET phase = $2, updated_at = now()
         WHERE thread_key = $1
           AND ($3::int IS NULL OR cycle = $3::int)
           AND ($4::text IS NULL OR head_sha = $4::text)`,
        [threadKey, phase, guard.cycle ?? null, guard.headSha ?? null],
      ),
    );
    return result.rowCount > 0;
  }

  async setClosed(threadKey: string, closed: boolean): Promise<void> {
    await this.write(threadKey, async (tx) => {
      await tx.query(
        `UPDATE thread SET closed_at = CASE WHEN $2 THEN now() END, updated_at = now()
         WHERE thread_key = $1 AND (closed_at IS NOT NULL) <> $2::boolean`,
        [threadKey, closed],
      );
      if (!closed) return;
      // They hold content of the repository, and no round follows.
      await tx.query("DELETE FROM shadow_commit WHERE thread_key = $1", [threadKey]);
    });
  }

  /** Compare-and-set on the stored head; a replay after it applied reports true only if the head is still `headSha`. */
  async setHead(
    threadKey: string,
    headSha: string,
    expectedPrevious: string | null,
  ): Promise<boolean> {
    return this.write(threadKey, async (tx, attempt) => {
      const result = await tx.query(
        `UPDATE thread SET head_sha = $2, updated_at = now()
         WHERE thread_key = $1 AND head_sha IS NOT DISTINCT FROM $3`,
        [threadKey, headSha, expectedPrevious],
      );
      if (result.rowCount > 0) return true;
      if (attempt === 1 || expectedPrevious === headSha) return false;
      // The answer to an earlier try was lost; it applied if the head is now the one asked for.
      const now = await tx.query(`SELECT 1 FROM thread WHERE thread_key = $1 AND head_sha = $2`, [
        threadKey,
        headSha,
      ]);
      return now.rowCount > 0;
    });
  }

  async list(filter: ThreadFilter = {}): Promise<Thread[]> {
    const limit = Math.min(1_000, Math.max(1, Math.floor(filter.limit ?? 100)));
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<ThreadRow>(
        `SELECT ${COLUMNS} FROM thread
         WHERE ($1::text IS NULL OR repo = $1::text)
           AND ($2::text[] IS NULL OR phase = ANY($2::text[]))
           AND ($4::text IS NULL OR head_sha = $4::text)
         ORDER BY updated_at DESC, thread_key
         LIMIT $3`,
        [
          filter.repo ?? null,
          filter.phases === undefined ? null : [...filter.phases],
          limit,
          filter.headSha ?? null,
        ],
      ),
    );
    return result.rows.map(toThread);
  }
}

/** The stored cycle, if the call with id `op` was the last to move it. */
async function cycleWrittenBy(
  tx: Queryable,
  threadKey: string,
  op: string,
): Promise<number | null> {
  const stored = await tx.query<{ cycle: number }>(
    `SELECT cycle FROM thread WHERE thread_key = $1 AND cycle_op = $2`,
    [threadKey, op],
  );
  return stored.rows[0]?.cycle ?? null;
}

/** First key of the advisory lock that serialises `ensure` calls naming one thread identity. */
const THREAD_LOCK_SPACE = 4_241_002;

/** The forge instance a thread key names: the part after `#<n>@`, empty for the default forge. */
export function forgeOf(threadKey: string): string {
  return /#\d+@(.+)$/.exec(threadKey)?.[1] ?? "";
}

/** Tables that carry a thread's state under its key, re-keyed with it. `job` and the pipeline's state rows are handled apart. */
const KEYED_TABLES = [
  "thread_wait",
  "work_log",
  "hold",
  "effect",
  "retry_budget",
  "preserved_work",
] as const;

/**
 * Takes a thread off a key that another repository has now: its own was
 * renamed and has not been seen under its new name for this pull request. It
 * waits under its immutable id, a key no handler can act on, with everything
 * parked under it, and `ensure` finds it by the id when it is seen again.
 *
 * Jobs stay: one under this key names the pull request that has it now, and
 * reads everything else from the code host. The event that shows the old
 * repository under its new name plans its work again.
 */
async function stepAside(tx: Queryable, thread: ThreadRow, repoId: string): Promise<void> {
  const from = thread.thread_key;
  const forge = forgeOf(from);
  const named = await tx.query<{ repo: string }>(
    `SELECT repo FROM repo_name WHERE forge = $1 AND repo_id = $2 AND held AND repo <> $3`,
    [forge, repoId, thread.repo],
  );
  const key = `id:${repoId}#${String(thread.pr)}${forge === "" ? "" : `@${forge}`}`;
  await moveThread(tx, from, key, named.rows[0]?.repo ?? idScope({ forge, repoId }));
}

/** Moves a renamed thread to its new key, with its jobs, and notes who has the name. */
async function rekey(tx: Queryable, from: string, to: string, repo: string): Promise<ThreadRow> {
  const row = await moveThread(tx, from, to, repo);
  if (row.repo_id !== null) await seeRepoName(tx, forgeOf(to), row.repo_id, repo);
  await moveJobs(tx, from, to);
  return row;
}

/**
 * Moves a thread and everything parked under its key to a new key, without its
 * jobs ({@link moveJobs}). An effect that a running job had
 * only reserved is dropped: nothing was sent, and that job can no longer send
 * it. One that may have been sent moves, and is settled by its probe.
 */
async function moveThread(
  tx: Queryable,
  from: string,
  to: string,
  repo: string,
): Promise<ThreadRow> {
  const moved = await tx.query<ThreadRow>(
    `UPDATE thread SET thread_key = $2, repo = $3, updated_at = now(),
            former_keys = array_append(array_remove(array_remove(former_keys, $1), $2), $1)
     WHERE thread_key = $1
     RETURNING ${COLUMNS}`,
    [from, to, repo],
  );
  const row = moved.rows[0];
  if (row === undefined) throw new Error("thread: the row to re-key vanished");
  await tx.query(`DELETE FROM effect WHERE thread_key = $1 AND state = 'reserved'`, [from]);
  for (const table of KEYED_TABLES) {
    await tx.query(`UPDATE ${table} SET thread_key = $2 WHERE thread_key = $1`, [from, to]);
  }
  await rekeyState(tx, from, to);
  await rekeyBreaker(tx, from, to);
  await rekeyUsage(tx, from, to, repo);
  await moveRepoUsage(tx, to, repo);
  return row;
}
