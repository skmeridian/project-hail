/** Durable raw build answers on the planner's bounded answer table. */
import { createHash } from "node:crypto";
import { z } from "zod";

import type { PgPlanAnswers } from "../../core/planAnswers.js";
import type { JsonObject } from "../../core/types.js";
import type { StoredBuildAnswer } from "../handlers/buildRun.js";
import type { BuildRunPorts } from "../handlers/buildRun.js";

export interface BuildRunIdentity {
  readonly forge: string;
  readonly repoId: string;
  readonly issue: number;
  readonly round: number;
  readonly base: string;
  readonly planDigest: string;
  /** Number of failed attempts of this round. */
  readonly attempt: number;
}

/** Stable build question id, domain separated from planner ids. */
export function buildRunId(input: BuildRunIdentity): string {
  if (![input.issue, input.round].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new TypeError("build run id: issue and round must be positive integers");
  }
  if (!Number.isSafeInteger(input.attempt) || input.attempt < 0) {
    throw new TypeError("build run id: attempt must be a non-negative integer");
  }
  return createHash("sha256")
    .update(
      JSON.stringify([
        "build",
        input.forge,
        input.repoId,
        input.issue,
        input.round,
        input.base,
        input.planDigest,
        input.attempt,
      ]),
      "utf8",
    )
    .digest("hex");
}

export function buildAnswerStore(
  answers: Pick<PgPlanAnswers, "get" | "store">,
  of: Pick<BuildRunIdentity, "forge" | "repoId" | "issue">,
  runId: string,
): Pick<BuildRunPorts, "stored" | "storeAnswer"> {
  return {
    stored: async () => {
      const row = await answers.get(runId);
      if (row === null) return null;
      const rest = restOf(row.final);
      return rest === null ? null : { raw: row.raw, nonce: row.nonce, ...rest };
    },
    storeAnswer: async (answer: StoredBuildAnswer) => {
      const { raw, nonce, work, corrections, repairs, runners } = answer;
      const final: JsonObject = { work, corrections, repairs, runners: [...runners] };
      const repaired = repairs > 0;
      await answers.store({ ...of, runId, raw, nonce, repaired, final, replacesEnding: true });
    },
  };
}

export type BuildAnswerStore = (
  of: Pick<BuildRunIdentity, "forge" | "repoId" | "issue">,
  runId: string,
) => Pick<BuildRunPorts, "stored" | "storeAnswer">;

/** What the column `final` holds for a build. Any other shape is no answer of a build. */
const REST = z.strictObject({
  work: z.string().min(1).nullable(),
  corrections: z.int().min(0),
  repairs: z.int().min(0),
  runners: z.array(z.string()).default([]),
});
const restOf = (final: unknown): z.infer<typeof REST> | null => REST.safeParse(final).data ?? null;
