import {
  repairMessage,
  standaloneRepairPrompt,
  type ResultCheck,
  type ResultMarkers,
} from "./resultCheck.js";
import type { ModelSession } from "./session.js";
import type { ModelReply } from "./types.js";

/**
 * How the one repair turn is sent.
 *
 * - `continue`: the conversation goes on with a short message holding the
 *   validation error. The model still sees its task, so it can fix content.
 * - `answer-only`: a fresh, small conversation holding only the unusable
 *   answer and the error. Far fewer tokens, enough to fix format mistakes,
 *   and the right choice for a model with a small context window.
 * - `off`: no repair; an unusable answer is returned as it is.
 */
export type RepairMode = "continue" | "answer-only" | "off";

/** Settings for settling a final answer. */
export interface SettleOptions {
  readonly check: ResultCheck;
  readonly role: string;
  readonly markers: ResultMarkers;
  readonly repair: RepairMode;
  /** Most of an unusable answer that an `answer-only` repair sends back. */
  readonly maxRepairAnswerChars: number;
}

/**
 * Turns the model's last reply into the run's final answer, spending at most
 * ONE repair turn when the result block is missing or invalid.
 *
 * Invariants: never more than one repair request, whatever the model does;
 * the repair request offers no tools; a refusal is not argued with; and when
 * the repair does not produce a usable block either, the original answer is
 * returned unchanged, so the host reads it as "no result" and nothing is
 * inferred from it.
 */
export async function settleFinalAnswer(
  session: ModelSession,
  reply: ModelReply,
  options: SettleOptions,
): Promise<string> {
  const first = options.check(reply.text, options.role);
  if (first.ok || options.repair === "off" || reply.stop === "refused") return reply.text;

  if (options.repair === "answer-only") {
    session.restart([
      {
        role: "user",
        text: standaloneRepairPrompt({
          answer: reply.text,
          detail: first.detail,
          markers: options.markers,
          maxAnswerChars: options.maxRepairAnswerChars,
        }),
      },
    ]);
  } else {
    session.addUser(
      repairMessage({
        detail: first.detail,
        truncated: reply.stop === "truncated",
        markers: options.markers,
      }),
    );
  }
  const repaired = await session.ask([]);
  return options.check(repaired.text, options.role).ok ? repaired.text : reply.text;
}
