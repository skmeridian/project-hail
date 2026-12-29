/** Gives `runPlan` its stored answers. What is read back is checked again: a stored text is not trusted. */
import type { PgPlanAnswers } from "../../core/planAnswers.js";
import type { JsonObject, JsonValue } from "../../core/types.js";
import type { PlanEnding } from "../handlers/planRun.js";
import type { PlanAnswerStore } from "../handlers/ports.js";
import { parsePlan } from "../protocol/build.js";

export function planAnswerStore(answers: Pick<PgPlanAnswers, "get" | "store">): PlanAnswerStore {
  return (of) => ({
    stored: async (runId) => {
      const row = await answers.get(runId);
      if (row === null) return null;
      const { raw, nonce, repaired, failure } = row;
      const final = readEnding(row.final, raw, nonce);
      return {
        ...{ raw, nonce, repaired },
        ...(failure === undefined ? {} : { failure }),
        ...(final === null ? {} : { final }),
      };
    },
    storeRaw: (runId, answer) => answers.store({ ...answer, ...of, runId }),
    storeFinal: async (runId, result) => {
      const row = await answers.get(runId);
      if (row === null) throw new Error("the planner's answer was not stored before its ending");
      const final: JsonObject =
        result.kind === "plan" ? { kind: "plan" } : { kind: result.kind, reason: result.reason };
      await answers.store({ ...row, ...of, final });
    },
  });
}

/** Null for anything that is not an ending of this answer: `runPlan` then works from the answer itself. */
function readEnding(
  kept: JsonValue | undefined,
  raw: string | null,
  nonce: string,
): PlanEnding | null {
  if (typeof kept !== "object" || kept === null || Array.isArray(kept)) return null;
  const { kind, reason } = kept as JsonObject;
  if (kind === "no-usable-answer" && typeof reason === "string") return { kind, reason, raw };
  if (kind !== "plan" || raw === null) return null;
  const parsed = parsePlan(raw, { nonce });
  return parsed.ok ? { kind, plan: parsed.value, raw } : null;
}
