import { isGenerationState, isLegalMove, isTerminal } from "./generation.js";
import type { GenerationState } from "./generation.js";
import { parseHealthReport } from "./health.js";
import type { HealthReport } from "./health.js";
import { column, date, dateOrNull, intOrNull, isRowId, text, textOrNull } from "./sql.js";
import type { SqlExecutor } from "./sql.js";
import type {
  GenerationFilter,
  GenerationPatch,
  GenerationRecord,
  GenerationStore,
  NewGeneration,
} from "./store.js";

const COLUMNS =
  "id, supervisor, host, version, state, pid, started_at, state_changed_at, heartbeat_at, " +
  "health, finished_at, exit_code, reason";

const DEFAULT_LIMIT = 50;

function toRecord(row: unknown): GenerationRecord {
  const state = column(row, "state");
  if (!isGenerationState(state)) throw new Error("worker_generation.state holds an unknown state");
  const health = column(row, "health");
  return {
    id: text(row, "id"),
    supervisor: text(row, "supervisor"),
    host: text(row, "host"),
    version: text(row, "version"),
    state,
    pid: intOrNull(row, "pid"),
    startedAt: date(row, "started_at"),
    stateChangedAt: date(row, "state_changed_at"),
    heartbeatAt: dateOrNull(row, "heartbeat_at"),
    health: health == null ? null : parseHealthReport(health),
    finishedAt: dateOrNull(row, "finished_at"),
    exitCode: intOrNull(row, "exit_code"),
    reason: textOrNull(row, "reason"),
  };
}

/**
 * Postgres implementation of {@link GenerationStore} over `worker_generation`.
 * Every state change is a single compare-and-set statement, so two processes
 * acting on stale reads cannot both move a generation.
 */
export class PgGenerationStore implements GenerationStore {
  constructor(private readonly db: SqlExecutor) {}

  async create(input: NewGeneration): Promise<GenerationRecord> {
    const result = await this.db.query(
      `INSERT INTO worker_generation (supervisor, host, version)
       VALUES ($1, $2, $3)
       RETURNING ${COLUMNS}`,
      [input.supervisor, input.host, input.version],
    );
    return toRecord(result.rows[0]);
  }

  async transition(
    id: string,
    from: GenerationState,
    to: GenerationState,
    patch: GenerationPatch = {},
  ): Promise<boolean> {
    if (!isLegalMove(from, to)) {
      throw new Error(`a generation cannot move from ${from} to ${to}`);
    }
    if (!isRowId(id)) return false;
    const result = await this.db.query(
      `UPDATE worker_generation
          SET state = $3,
              state_changed_at = now(),
              pid = COALESCE($4::integer, pid),
              exit_code = COALESCE($5::integer, exit_code),
              reason = COALESCE($6::text, reason),
              finished_at = CASE WHEN $7::boolean THEN now() ELSE finished_at END
        WHERE id = $1::bigint AND state = $2`,
      [
        id,
        from,
        to,
        patch.pid ?? null,
        patch.exitCode ?? null,
        patch.reason ?? null,
        isTerminal(to),
      ],
    );
    return result.rowCount === 1;
  }

  async checkIn(id: string): Promise<GenerationState | null> {
    if (!isRowId(id)) return null;
    const result = await this.db.query(
      `UPDATE worker_generation SET heartbeat_at = now() WHERE id = $1::bigint RETURNING state`,
      [id],
    );
    const state = column(result.rows[0], "state");
    return isGenerationState(state) ? state : null;
  }

  async reportHealth(id: string, report: HealthReport): Promise<boolean> {
    if (!isRowId(id)) return false;
    const result = await this.db.query(
      `UPDATE worker_generation
          SET health = $2::jsonb, heartbeat_at = now()
        WHERE id = $1::bigint AND state IN ('starting', 'probing')`,
      [id, JSON.stringify(report)],
    );
    return result.rowCount === 1;
  }

  async get(id: string): Promise<GenerationRecord | null> {
    if (!isRowId(id)) return null;
    const result = await this.db.query(
      `SELECT ${COLUMNS} FROM worker_generation WHERE id = $1::bigint`,
      [id],
    );
    const row = result.rows[0];
    return row === undefined ? null : toRecord(row);
  }

  async list(filter: GenerationFilter = {}): Promise<GenerationRecord[]> {
    const result = await this.db.query(
      `SELECT ${COLUMNS}
         FROM worker_generation
        WHERE ($1::text IS NULL OR supervisor = $1)
          AND ($2::text[] IS NULL OR state = ANY($2))
        ORDER BY id DESC
        LIMIT $3`,
      [filter.supervisor ?? null, filter.states ?? null, filter.limit ?? DEFAULT_LIMIT],
    );
    return result.rows.map(toRecord);
  }

  async pruneFinished(before: Date, limit: number): Promise<number> {
    const result = await this.db.query(
      `DELETE FROM worker_generation
        WHERE id IN (SELECT id FROM worker_generation
                      WHERE finished_at IS NOT NULL AND finished_at < $1
                      ORDER BY finished_at
                      LIMIT $2)`,
      [before, limit],
    );
    return result.rowCount ?? 0;
  }
}
