import { randomUUID } from "node:crypto";

import type { Db, Queryable } from "./db.js";
import type { LostRunMarker, OpenRunReader } from "./janitorRun.js";
import { writeState } from "./stateRows.js";
import type { StateStoreOptions } from "./stateRows.js";
import type {
  AccountPlace,
  AgentRunEnd,
  AgentRunProgress,
  AgentRunRecord,
  AgentRunState,
  AgentRunStore,
  NewAgentRun,
} from "./types.js";

const COLUMNS = `id, job_id, thread_key, role, runner, model, effort, host, pid, state, started_at,
  heartbeat_at, last_activity_at, finished_at, result_path, transcript_path, exit_code, failure,
  tool, tool_since, idle_limit_ms, ended`;

interface AgentRunRow {
  readonly id: string;
  readonly job_id: string;
  readonly thread_key: string;
  readonly role: string;
  readonly runner: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly host: string;
  /** The driver returns `bigint` as text. */
  readonly pid: string | null;
  readonly state: AgentRunState;
  readonly started_at: Date;
  readonly heartbeat_at: Date;
  readonly last_activity_at: Date | null;
  readonly finished_at: Date | null;
  readonly result_path: string | null;
  readonly transcript_path: string | null;
  readonly exit_code: string | null;
  readonly failure: string | null;
  readonly tool: string | null;
  readonly tool_since: Date | null;
  readonly idle_limit_ms: string | null;
  readonly ended: string | null;
}

function toRecord(row: AgentRunRow): AgentRunRecord {
  return {
    id: row.id,
    jobId: row.job_id,
    threadKey: row.thread_key,
    role: row.role,
    runner: row.runner,
    model: row.model,
    effort: row.effort,
    pid: row.pid === null ? null : Number(row.pid),
    host: row.host,
    state: row.state,
    startedAt: row.started_at,
    heartbeatAt: row.heartbeat_at,
    lastActivityAt: row.last_activity_at,
    finishedAt: row.finished_at,
    resultPath: row.result_path,
    transcriptPath: row.transcript_path,
    exitCode: row.exit_code === null ? null : Number(row.exit_code),
    failure: row.failure,
    tool:
      row.tool === null || row.tool_since === null
        ? null
        : { name: row.tool, since: row.tool_since },
    idleLimitMs: row.idle_limit_ms === null ? null : Number(row.idle_limit_ms),
    ended: row.ended,
  };
}

/**
 * SQL: true for a run `r` that nobody supervises any more. Its own heartbeat
 * is older than `$n` seconds AND the job claim it was started under is gone
 * or equally silent. A quiet agent sends no heartbeat for a long time, so its
 * worker's claim alone keeps the run alive. A later claim of the same job is
 * another attempt with its own run and does not.
 */
const unsupervised = (n: number): string => {
  const limit = `now() - make_interval(secs => $${String(n)})`;
  return `(r.heartbeat_at < ${limit} AND NOT EXISTS (
     SELECT 1 FROM job j
     WHERE j.id::text = r.job_id AND j.state = 'claimed' AND j.claimed_at <= r.started_at
       AND j.heartbeat_at >= ${limit}))`;
};

/**
 * Whether the account has a free place, under a lock that lasts until the
 * transaction ends.
 *
 * A run holds its place while a worker supervises it, and in any case while
 * the ledger has a process of it that is not known to have ended: an agent
 * outlives a worker that is killed and goes on using the sign-in. The time the
 * row was given bounds that, so a host that never comes back frees the place
 * too. It is counted from the start of the run on the database's clock: the
 * row's own times are the worker's, whose clock may be wrong.
 */
async function hasRoom(
  tx: Queryable,
  { account, maxRuns, everyHost, leaseMs }: AccountPlace,
  host: string,
  ownId: string,
): Promise<boolean> {
  if (maxRuns === null) return true;
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`account:${account}`]);
  // Not the run itself: a start that is sent again after a lost answer finds its own row.
  const { rows } = await tx.query<{ taken: number }>(
    `SELECT count(*)::int AS taken FROM agent_run r
     WHERE account = $1 AND id <> $2 AND ($3::text IS NULL OR host = $3)
       AND ((finished_at IS NULL AND NOT ${unsupervised(4)})
         OR r.id IN (SELECT p.owner_id FROM resource p
                     WHERE p.kind = 'process' AND p.owner_kind = 'run' AND p.state <> 'released'
                       AND r.started_at + (p.expires_at - p.created_at) > now()))`,
    [account, ownId, everyHost ? null : host, Math.ceil(leaseMs / 1000)],
  );
  return (rows[0]?.taken ?? maxRuns) < maxRuns;
}

/**
 * Agent runs on Postgres.
 *
 * Unlike the other per-thread state, a run is found whatever the mode: the
 * process and its files are just as real in shadow mode, nothing is decided
 * on a run row, and a repository that changes mode during a run must not
 * strand it as running. The row still says in which mode it was started.
 *
 * `start` and `touch` are fenced. `finish` is not: a worker that lost its
 * ownership lease must still be able to say its process has ended, or the
 * janitor would take the run's resources for live ones for ever.
 */
export class PgAgentRunStore implements AgentRunStore, LostRunMarker, OpenRunReader {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  async start(run: NewAgentRun): Promise<AgentRunRecord> {
    const started = await this.insert(run, null);
    if (started === null) throw new Error("agent_run: the started run was not returned");
    return started;
  }

  startWithin(run: NewAgentRun, place: AccountPlace): Promise<AgentRunRecord | null> {
    return this.insert(run, place);
  }

  /**
   * Records a run. With a place, its account is locked until the row is
   * committed, so the count cannot be out of date. A run whose worker died holds
   * its place for one lease, and while its agent may still run.
   */
  private async insert(
    run: NewAgentRun,
    place: AccountPlace | null,
  ): Promise<AgentRunRecord | null> {
    // Made outside the retry, so a start whose answer was lost finds its own row.
    const id = randomUUID();
    const result = await writeState(
      this.db,
      this.options,
      run.threadKey,
      "replay-safe",
      async (tx, shadow) => {
        if (place !== null && !(await hasRoom(tx, place, run.host, id))) return null;
        return tx.query<AgentRunRow>(
          `INSERT INTO agent_run (id, job_id, thread_key, shadow, role, runner, model, effort, host,
                                  state, result_path, transcript_path, account)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'starting', $10, $11, $12)
           ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id
           RETURNING ${COLUMNS}`,
          [
            id,
            run.jobId,
            run.threadKey,
            shadow,
            run.role,
            run.runner,
            run.model,
            run.effort,
            run.host,
            run.resultPath,
            run.transcriptPath,
            place?.account ?? null,
          ],
        );
      },
    );
    if (result === null) return null;
    const row = result.rows[0];
    if (row === undefined) throw new Error("agent_run: the started run was not returned");
    return toRecord(row);
  }

  async touch(runId: string, progress: AgentRunProgress = {}): Promise<boolean> {
    const run = await this.get(runId);
    if (run === null || run.finishedAt !== null) return false;
    return writeState(this.db, this.options, run.threadKey, "replay-safe", async (tx) => {
      const result = await tx.query(
        `UPDATE agent_run
         SET heartbeat_at = now(),
             pid = COALESCE($2::bigint, pid),
             state = COALESCE($3::text, state),
             last_activity_at = GREATEST(last_activity_at, $4::timestamptz),
             tool = CASE WHEN $5::boolean THEN $6::text ELSE tool END,
             tool_since = CASE WHEN $5::boolean THEN $7::timestamptz ELSE tool_since END,
             idle_limit_ms = COALESCE($8::bigint, idle_limit_ms)
         WHERE id = $1 AND finished_at IS NULL`,
        [
          ...[runId, progress.pid ?? null, progress.state ?? null, progress.lastActivityAt ?? null],
          ...[progress.tool !== undefined, progress.tool?.name ?? null],
          ...[progress.tool?.since ?? null, progress.idleLimitMs ?? null],
        ],
      );
      return result.rowCount > 0;
    });
  }

  async finish(runId: string, end: AgentRunEnd): Promise<void> {
    await this.db.retry("replay-safe", () =>
      this.db.query(
        `UPDATE agent_run SET state = $2, exit_code = $3, failure = $4, ended = $5, finished_at = now()
         WHERE id = $1 AND finished_at IS NULL`,
        [runId, end.state, end.exitCode, end.failure, end.ended ?? null],
      ),
    );
  }

  /**
   * Ends, as `lost`, the runs nobody has supervised for `staleSeconds`
   * ({@link unsupervised}).
   *
   * One statement on the database clock: a heartbeat that arrives first
   * wins. Not fenced, for the reason `finish` is not, and because the janitor
   * cleans up after workers that no longer own anything.
   */
  async markLost(staleSeconds: number): Promise<readonly string[]> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ id: string }>(
        `UPDATE agent_run r SET state = 'lost', failure = 'host-gone', finished_at = now()
         WHERE r.finished_at IS NULL AND ${unsupervised(1)}
         RETURNING r.id`,
        [staleSeconds],
      ),
    );
    return result.rows.map((row) => row.id);
  }

  async openRuns(runIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ id: string; thread_key: string }>(
        `SELECT r.id, r.thread_key FROM agent_run r JOIN thread t ON t.thread_key = r.thread_key
         WHERE t.closed_at IS NULL AND r.id = ANY($1::text[])`,
        [[...runIds]],
      ),
    );
    return new Map(result.rows.map((row) => [row.id, row.thread_key]));
  }

  /** Ends one run as `lost`, unless it has ended. For a caller that has proof that its worker is gone. */
  async endLost(runId: string): Promise<void> {
    await this.finish(runId, { state: "lost", exitCode: null, failure: "host-gone" });
  }

  async get(runId: string): Promise<AgentRunRecord | null> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<AgentRunRow>(`SELECT ${COLUMNS} FROM agent_run WHERE id = $1`, [runId]),
    );
    const row = result.rows[0];
    return row === undefined ? null : toRecord(row);
  }

  async listActive(host?: string): Promise<AgentRunRecord[]> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<AgentRunRow>(
        `SELECT ${COLUMNS} FROM agent_run
         WHERE finished_at IS NULL AND ($1::text IS NULL OR host = $1::text)
         ORDER BY started_at, id`,
        [host ?? null],
      ),
    );
    return result.rows.map(toRecord);
  }
}
