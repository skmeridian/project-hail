import type { Logger } from "../../core/types.js";
import type { SpecIgnoredReason } from "../types.js";
import type { TrustedInstructions } from "./ports.js";

const WHY: Readonly<Record<SpecIgnoredReason, string>> = {
  "last-editor-unknown": "it is not certain who last edited the description",
  "last-editor-not-trusted": "the last editor of the description is not a trusted account",
  "edited-by-hail": "Hail itself last edited the description",
  "history-incomplete": "the edit history of the description does not show who wrote them",
  "line-not-trusted": "an account that is not trusted wrote them",
};

const AGAIN = "They count again when a trusted person edits the description.";

const WHAT_NOW: Readonly<Partial<Record<SpecIgnoredReason, string>>> = {
  "history-incomplete": "No such line counts on this pull request any more.",
  "line-not-trusted":
    "To make one count, a trusted person changes its words, or takes it out, saves, and writes it again.",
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
  const some = instructions.specLines.length > 0 && ignored.reason === "line-not-trusted";
  const which = some ? `${String(ignored.count)} of the` : "The";
  const note = `${which} \`Spec:\` lines in the description were not used, because ${WHY[ignored.reason]}. ${WHAT_NOW[ignored.reason] ?? AGAIN}`;
  return summary === "" ? note : `${summary}\n\n${note}`;
}
