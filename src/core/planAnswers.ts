import type { Db } from "./db.js";
import type { JsonValue } from "./types.js";

export interface PlanAnswerRow {
  readonly runId: string;
  readonly nonce: string;
  readonly raw: string | null;
  readonly repaired: boolean;
  readonly failure?: string;
  readonly final?: JsonValue;
}

/** Durable, size-bounded paid planner answers, keyed by the stable question id. */
export class PgPlanAnswers {
  constructor(private readonly db: Pick<Db, "query">) {}

  async get(runId: string): Promise<PlanAnswerRow | null> {
    const result = await this.db.query<{
      nonce: string;
      raw_answer: string | null;
      repaired: boolean;
      failure: string | null;
      final: JsonValue | null;
    }>("SELECT nonce, raw_answer, repaired, failure, final FROM plan_answer WHERE run_id = $1", [
      runId,
    ]);
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      runId,
      nonce: row.nonce,
      raw: row.raw_answer,
      repaired: row.repaired,
      ...(row.failure === null ? {} : { failure: row.failure }),
      ...(row.final === null ? {} : { final: row.final }),
    };
  }

  async store(
    input: PlanAnswerRow & {
      readonly forge: string;
      readonly repoId: string;
      readonly issue: number;
    },
  ): Promise<void> {
    if (input.raw !== null && Buffer.byteLength(input.raw, "utf8") > 1024 * 1024) {
      throw new RangeError("plan answer exceeds the storage limit");
    }
    const saved = await this.db.query(
      `INSERT INTO plan_answer (run_id, nonce, raw_answer, repaired, failure, final, forge, repo_id, issue)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
       ON CONFLICT (run_id) DO UPDATE SET raw_answer = EXCLUDED.raw_answer, repaired = EXCLUDED.repaired,
         failure = EXCLUDED.failure, final = COALESCE(EXCLUDED.final, plan_answer.final)
       WHERE plan_answer.nonce = EXCLUDED.nonce AND plan_answer.forge = EXCLUDED.forge
         AND plan_answer.repo_id = EXCLUDED.repo_id AND plan_answer.issue = EXCLUDED.issue`,
      [
        input.runId,
        input.nonce,
        input.raw,
        input.repaired,
        input.failure ?? null,
        input.final === undefined ? null : JSON.stringify(input.final),
        input.forge,
        input.repoId,
        input.issue,
      ],
    );
    if (saved.rowCount !== 1) throw new Error("plan answer identity changed during storage");
  }
}
