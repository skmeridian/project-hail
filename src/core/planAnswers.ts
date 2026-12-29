import type { Db } from "./db.js";
import type { JsonValue } from "./types.js";

export interface PlanAnswerRow {
  readonly runId: string;
  readonly nonce: string;
  readonly raw: string;
  readonly repaired: boolean;
  readonly final?: JsonValue;
}

/** A longer answer is not stored. */
export const MAX_PLAN_ANSWER_BYTES = 1024 * 1024;

/** Durable, size-bounded paid planner answers, keyed by the stable question id. */
export class PgPlanAnswers {
  constructor(private readonly db: Pick<Db, "query">) {}

  async get(runId: string): Promise<PlanAnswerRow | null> {
    const result = await this.db.query<{
      nonce: string;
      raw_answer: string;
      repaired: boolean;
      final: JsonValue | null;
    }>("SELECT nonce, raw_answer, repaired, final FROM plan_answer WHERE run_id = $1", [runId]);
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      runId,
      nonce: row.nonce,
      raw: row.raw_answer,
      repaired: row.repaired,
      ...(row.final === null ? {} : { final: row.final }),
    };
  }

  /**
   * Stores an answer, or its ending. A later attempt asks with another nonce,
   * and its answer replaces the earlier one whole, as long as that one has no
   * ending.
   * @throws when the row belongs to another issue, or has an ending of another answer
   */
  async store(
    input: PlanAnswerRow & {
      readonly forge: string;
      readonly repoId: string;
      readonly issue: number;
      /** The ending in the row cannot be read any more, as after an update: this answer takes its place. */
      readonly replacesEnding?: boolean;
    },
  ): Promise<void> {
    if (Buffer.byteLength(input.raw, "utf8") > MAX_PLAN_ANSWER_BYTES) {
      throw new RangeError("plan answer exceeds the storage limit");
    }
    const saved = await this.db.query(
      `INSERT INTO plan_answer (run_id, nonce, raw_answer, repaired, final, forge, repo_id, issue)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
       ON CONFLICT (run_id) DO UPDATE SET nonce = EXCLUDED.nonce, raw_answer = EXCLUDED.raw_answer,
         repaired = EXCLUDED.repaired, final = CASE WHEN $9 THEN EXCLUDED.final ELSE COALESCE(EXCLUDED.final, plan_answer.final) END
       WHERE ($9 OR plan_answer.final IS NULL OR plan_answer.nonce = EXCLUDED.nonce) AND plan_answer.forge = EXCLUDED.forge
         AND plan_answer.repo_id = EXCLUDED.repo_id AND plan_answer.issue = EXCLUDED.issue`,
      [
        input.runId,
        input.nonce,
        input.raw,
        input.repaired,
        input.final === undefined ? null : JSON.stringify(input.final),
        input.forge,
        input.repoId,
        input.issue,
        input.replacesEnding === true,
      ],
    );
    if (saved.rowCount !== 1) throw new Error("plan answer identity changed during storage");
  }
}
