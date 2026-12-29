/** Durable raw build answers on the planner's bounded answer table. */
import { createHash } from "node:crypto";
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
      const work = keptWork(row.final);
      return work === undefined
        ? null
        : { raw: row.raw, nonce: row.nonce, repaired: row.repaired, work };
    },
    storeAnswer: async (answer: StoredBuildAnswer) => {
      const final: JsonObject = { work: answer.work };
      await answers.store({ ...answer, ...of, runId, final, replacesEnding: true });
    },
  };
}

export type BuildAnswerStore = (
  of: Pick<BuildRunIdentity, "forge" | "repoId" | "issue">,
  runId: string,
) => Pick<BuildRunPorts, "stored" | "storeAnswer">;

/** Exact one-key shape required in `final`; all other JSON is unreadable. */
function keptWork(final: unknown): string | null | undefined {
  if (typeof final !== "object" || final === null || Array.isArray(final)) return undefined;
  const object = final as Record<string, unknown>;
  if (Object.keys(object).length !== 1 || !Object.hasOwn(object, "work")) return undefined;
  return object["work"] === null || typeof object["work"] === "string" ? object["work"] : undefined;
}
