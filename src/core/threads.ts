import type { Db } from "./db.js";
import type { PhaseGuard, Thread, ThreadFilter, ThreadPhase, ThreadStore } from "./types.js";

const COLUMNS = `thread_key, repo, pr, cycle, phase, head_sha, updated_at`;

interface ThreadRow {
  readonly thread_key: string;
  readonly repo: string;
  readonly pr: number;
  readonly cycle: number;
  readonly phase: string;
  readonly head_sha: string | null;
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
 */
export class PgThreadStore implements ThreadStoreExt {
  constructor(private readonly db: Db) {}

  async get(threadKey: string): Promise<Thread | null> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<ThreadRow>(`SELECT ${COLUMNS} FROM thread WHERE thread_key = $1`, [threadKey]),
    );
    const row = result.rows[0];
    return row === undefined ? null : toThread(row);
  }

  /** The first writer creates the row; everyone gets the stored row, never their own arguments. */
  async ensure(threadKey: string, repo: string, pr: number): Promise<Thread> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<ThreadRow>(
        `WITH created AS (
           INSERT INTO thread (thread_key, repo, pr) VALUES ($1, $2, $3)
           ON CONFLICT (thread_key) DO NOTHING
           RETURNING ${COLUMNS}
         )
         SELECT ${COLUMNS} FROM created
         UNION ALL
         SELECT ${COLUMNS} FROM thread WHERE thread_key = $1
         LIMIT 1`,
        [threadKey, repo, pr],
      ),
    );
    const row = result.rows[0];
    if (row !== undefined) return toThread(row);
    // Another writer created the row after this statement's snapshot.
    const stored = await this.get(threadKey);
    if (stored === null) throw new Error("thread vanished while it was being created");
    return stored;
  }

  async beginCycle(threadKey: string, expectedCycle: number): Promise<number | null> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ cycle: number }>(
        `UPDATE thread SET cycle = cycle + 1, updated_at = now()
         WHERE thread_key = $1 AND cycle = $2
         RETURNING cycle`,
        [threadKey, expectedCycle],
      ),
    );
    return result.rows[0]?.cycle ?? null;
  }

  async handBackCycle(threadKey: string, cycle: number): Promise<boolean> {
    if (cycle <= 0) return false;
    const result = await this.db.retry("replay-safe", () =>
      this.db.query(
        `UPDATE thread SET cycle = cycle - 1, updated_at = now()
         WHERE thread_key = $1 AND cycle = $2`,
        [threadKey, cycle],
      ),
    );
    return result.rowCount > 0;
  }

  async setPhase(threadKey: string, phase: ThreadPhase, guard: PhaseGuard = {}): Promise<boolean> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query(
        `UPDATE thread SET phase = $2, updated_at = now()
         WHERE thread_key = $1
           AND ($3::int IS NULL OR cycle = $3::int)
           AND ($4::text IS NULL OR head_sha = $4::text)`,
        [threadKey, phase, guard.cycle ?? null, guard.headSha ?? null],
      ),
    );
    return result.rowCount > 0;
  }

  async setHead(threadKey: string, headSha: string): Promise<void> {
    await this.db.retry("replay-safe", () =>
      this.db.query(`UPDATE thread SET head_sha = $2, updated_at = now() WHERE thread_key = $1`, [
        threadKey,
        headSha,
      ]),
    );
  }

  async list(filter: ThreadFilter = {}): Promise<Thread[]> {
    const limit = Math.min(1_000, Math.max(1, Math.floor(filter.limit ?? 100)));
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<ThreadRow>(
        `SELECT ${COLUMNS} FROM thread
         WHERE ($1::text IS NULL OR repo = $1::text)
           AND ($2::text[] IS NULL OR phase = ANY($2::text[]))
         ORDER BY updated_at DESC, thread_key
         LIMIT $3`,
        [filter.repo ?? null, filter.phases === undefined ? null : [...filter.phases], limit],
      ),
    );
    return result.rows.map(toThread);
  }
}
