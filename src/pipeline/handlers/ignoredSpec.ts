import type { Logger } from "../../core/types.js";
import type { SpecIgnoredReason } from "../types.js";
import type { TrustedInstructions } from "./ports.js";

const WHY: Readonly<Record<SpecIgnoredReason, string>> = {
  "last-editor-unknown": "it is not certain who last edited the description",
  "last-editor-not-trusted": "the last editor of the description is not a trusted account",
  "edited-by-hail": "Hail itself last edited the description",
};

/** Logs that `Spec:` lines were not used, and why. Never logs the lines. */
export function logIgnoredSpec(
  log: Pick<Logger, "event">,
  instructions: TrustedInstructions,
  headSha: string,
): void {
  const ignored = instructions.ignoredSpecLines;
  if (ignored === undefined) return;
  log.event("instructions.ignored", {
    head: headSha,
    lines: ignored.count,
    reason: ignored.reason,
  });
}

/** The review summary, with a sentence of the host's own when `Spec:` lines were not used. */
export function withIgnoredSpecNote(summary: string, instructions: TrustedInstructions): string {
  const ignored = instructions.ignoredSpecLines;
  if (ignored === undefined) return summary;
  const note =
    `The \`Spec:\` lines in the description were not used, because ${WHY[ignored.reason]}. ` +
    "They count again when a trusted person edits the description.";
  return summary === "" ? note : `${summary}\n\n${note}`;
}
