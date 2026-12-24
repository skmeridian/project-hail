import { column, date, dateOrNull, isRowId, text, textOrNull } from "./sql.js";
import type { SqlExecutor } from "./sql.js";
import type { ReloadCompletion, ReloadRequest, ReloadRequestStore } from "./store.js";

const COLUMNS =
  "id, supervisor, requested_by, requested_at, completed_at, outcome, generation_id, detail";

function toRequest(row: unknown): ReloadRequest {
  const outcome = column(row, "outcome");
  return {
    id: text(row, "id"),
    supervisor: text(row, "supervisor"),
    requestedBy: text(row, "requested_by"),
    requestedAt: date(row, "requested_at"),
    completedAt: dateOrNull(row, "completed_at"),
    outcome: outcome === "promoted" || outcome === "rejected" ? outcome : null,
    generationId: textOrNull(row, "generation_id"),
    detail: textOrNull(row, "detail"),
  };
}

/**
 * Postgres implementation of {@link ReloadRequestStore} over
 * `worker_reload_request`. Completion is conditional on the row still being
 * pending, so a request is answered exactly once.
 */
export class PgReloadRequestStore implements ReloadRequestStore {
  constructor(private readonly db: SqlExecutor) {}

  async request(input: { supervisor: string; requestedBy: string }): Promise<ReloadRequest> {
    const result = await this.db.query(
      `INSERT INTO worker_reload_request (supervisor, requested_by)
       VALUES ($1, $2)
       RETURNING ${COLUMNS}`,
      [input.supervisor, input.requestedBy],
    );
    return toRequest(result.rows[0]);
  }

  async pending(supervisor: string): Promise<ReloadRequest[]> {
    const result = await this.db.query(
      `SELECT ${COLUMNS}
         FROM worker_reload_request
        WHERE supervisor = $1 AND completed_at IS NULL
        ORDER BY id`,
      [supervisor],
    );
    return result.rows.map(toRequest);
  }

  async complete(ids: readonly string[], completion: ReloadCompletion): Promise<number> {
    const valid = ids.filter(isRowId);
    if (valid.length === 0) return 0;
    const generation =
      completion.generationId !== null && isRowId(completion.generationId)
        ? completion.generationId
        : null;
    const result = await this.db.query(
      `UPDATE worker_reload_request
          SET completed_at = now(), outcome = $2, generation_id = $3::bigint, detail = $4
        WHERE id = ANY($1::bigint[]) AND completed_at IS NULL`,
      [valid, completion.outcome, generation, completion.detail],
    );
    return result.rowCount ?? 0;
  }

  async get(id: string): Promise<ReloadRequest | null> {
    if (!isRowId(id)) return null;
    const result = await this.db.query(
      `SELECT ${COLUMNS} FROM worker_reload_request WHERE id = $1::bigint`,
      [id],
    );
    const row = result.rows[0];
    return row === undefined ? null : toRequest(row);
  }

  async pruneCompleted(before: Date, limit: number): Promise<number> {
    const result = await this.db.query(
      `DELETE FROM worker_reload_request
        WHERE id IN (SELECT id FROM worker_reload_request
                      WHERE completed_at IS NOT NULL AND completed_at < $1
                      ORDER BY completed_at
                      LIMIT $2)`,
      [before, limit],
    );
    return result.rowCount ?? 0;
  }
}
