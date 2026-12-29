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
      const { raw, nonce, repaired } = row;
      const final = readEnding(row.final, raw, nonce);
      return {
        ...{ raw, nonce, repaired },
        ...(final === null ? {} : { final }),
      };
    },
    storeRaw: async (runId, answer) => {
      const row = await answers.get(runId);
      const replacesEnding =
        row?.final !== undefined && readEnding(row.final, row.raw, row.nonce) === null;
      await answers.store({ ...answer, ...of, runId, replacesEnding });
    },
    storeFinal: async (runId, result) => {
      const row = await answers.get(runId);
      if (row?.raw !== result.raw) {
        throw new Error("the planner's answer was not stored before its ending");
      }
      const final: JsonObject =
        result.kind === "plan" ? { kind: "plan" } : { kind: result.kind, reason: result.reason };
      await answers.store({ ...row, ...of, final });
    },
  });
}

/** Null for anything that is not an ending of this answer: `runPlan` then works from the answer itself. */
function readEnding(kept: JsonValue | undefined, raw: string, nonce: string): PlanEnding | null {
  if (typeof kept !== "object" || kept === null || Array.isArray(kept)) return null;
  const { kind, reason } = kept as JsonObject;
  if (kind === "no-usable-answer" && typeof reason === "string") return { kind, reason, raw };
  if (kind !== "plan") return null;
  const parsed = parsePlan(raw, { nonce });
  return parsed.ok ? { kind, plan: parsed.value, raw } : null;
}
