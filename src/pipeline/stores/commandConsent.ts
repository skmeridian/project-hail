import type { Db } from "../../core/db.js";
import { writeState } from "../../core/stateRows.js";
import type { StateStoreOptions } from "../../core/stateRows.js";
import type {
  CommandConsentEntry,
  CommandConsentRecord,
  CommandConsentStore,
} from "../consent/index.js";

interface ConsentRow {
  readonly stale: boolean;
  readonly state: "on" | "off" | null;
  readonly by_id: string | null;
  readonly by_login: string | null;
  readonly comment_id: string | null;
  readonly commented_at: Date | null;
}

function toRecord(threadKey: string, row: ConsentRow): CommandConsentRecord | null {
  const { state, by_id: byId, by_login: by, comment_id: commentId, commented_at: at } = row;
  if (state === null || byId === null || by === null || commentId === null || at === null) {
    return null;
  }
  return { threadKey, state, by, byId, commentId, at: at.toISOString() };
}

/**
 * Command consent on Postgres.
 *
 * Refreshes are numbered per thread under the thread's lock, and only the
 * newest may store its result.
 *
 * Invariant: a refresh in one mode makes the other mode's entry stale. A
 * repository that spent time in shadow mode therefore never resumes on the
 * consent it last recorded live, which a command given since may have
 * withdrawn: the entry reads as unreadable until a live refresh completes.
 */
export class PgCommandConsentStore implements CommandConsentStore {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  async get(threadKey: string): Promise<CommandConsentEntry> {
    const shadow = await this.options.isShadow(threadKey);
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<ConsentRow>(
        `SELECT stale, state, by_id, by_login, comment_id, commented_at
         FROM command_consent WHERE thread_key = $1 AND shadow = $2`,
        [threadKey, shadow],
      ),
    );
    const row = result.rows[0];
    if (row === undefined) return { record: null, stale: false };
    return { record: toRecord(threadKey, row), stale: row.stale };
  }

  markStale(threadKey: string): Promise<number> {
    return writeState(
      this.db,
      this.options,
      threadKey,
      "replay-safe",
      async (tx, shadow) => {
        const result = await tx.query<{ generation: string }>(
          `SELECT COALESCE(max(generation), 0) + 1 AS generation
         FROM command_consent WHERE thread_key = $1`,
          [threadKey],
        );
        const generation = Number(result.rows[0]?.generation);
        await tx.query(
          `INSERT INTO command_consent (thread_key, shadow, stale, generation)
         VALUES ($1, $2, true, $3) ON CONFLICT (thread_key, shadow) DO NOTHING`,
          [threadKey, shadow, generation],
        );
        await tx.query(
          `UPDATE command_consent SET stale = true, generation = $2, updated_at = now()
         WHERE thread_key = $1`,
          [threadKey, generation],
        );
        return generation;
      },
      "any",
    );
  }

  set(
    threadKey: string,
    record: CommandConsentRecord | null,
    generation: number,
  ): Promise<boolean> {
    return writeState(this.db, this.options, threadKey, "replay-safe", async (tx, shadow) => {
      const result = await tx.query(
        `UPDATE command_consent
         SET stale = false, state = $4, by_id = $5, by_login = $6, comment_id = $7,
             commented_at = $8::timestamptz, updated_at = now()
         WHERE thread_key = $1 AND shadow = $2 AND generation = $3`,
        [
          threadKey,
          shadow,
          generation,
          record?.state ?? null,
          record?.byId ?? null,
          record?.by ?? null,
          record?.commentId ?? null,
          record?.at ?? null,
        ],
      );
      return result.rowCount > 0;
    });
  }
}
