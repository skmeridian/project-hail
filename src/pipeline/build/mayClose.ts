import type { Read } from "./facts.js";

/** The only completion values that have a shape. Anything else was not said. */
export type Completion = "full" | "partial";

/** What the host knows when it asks whether it may close the issue. */
export interface CloseFacts {
  /** Missing, timed out and crashed are `ok: false`. Only the two words count. */
  readonly completion: Read<Completion>;
  /**
   * Every part's pull request has merged. The host passes true when there are
   * no parts. The parent closes only with the last part.
   */
  readonly partsMerged: Read<boolean>;
}

/**
 * Whether the host may write a closing line. The words are the host's.
 * `refers to` does not close the issue.
 */
export interface CloseRuling {
  readonly close: boolean;
  readonly words: "closing" | "refers to";
  readonly reason: string;
}

const refers = (reason: string): CloseRuling => ({ close: false, words: "refers to", reason });

/**
 * The completion field, shape-checked. Only the exact words `full` and
 * `partial` count. Missing, timed out, crashed, or any other value is not a
 * completion. Nothing calls this yet.
 */
export function readCompletion(value: unknown): Read<Completion> {
  return value === "full" || value === "partial" ? { ok: true, value } : { ok: false };
}

/**
 * The host writes a closing line only for an explicit `full` completion when
 * every part has merged. Anything else refers to the issue. Nothing calls
 * this yet.
 */
export function mayClose(facts: CloseFacts): CloseRuling {
  if (!facts.completion.ok) {
    return refers("There is no full completion, so the host writes that this refers to the issue.");
  }
  if (facts.completion.value !== "full") {
    return refers("The completion is partial, so the host writes that this refers to the issue.");
  }
  if (!facts.partsMerged.ok) {
    return refers(
      "Whether every part has merged could not be read, so the host writes that this refers to the issue.",
    );
  }
  if (!facts.partsMerged.value) {
    return refers("A part has not merged, so the host writes that this refers to the issue.");
  }
  return {
    close: true,
    words: "closing",
    reason: "The completion is full and every part has merged, so the host writes a closing line.",
  };
}

const NEGATION =
  "(?:(?:do|does|did|will|would|could|should)\\s+not\\s+|cannot\\s+|(?:don|doesn|didn|won|can)['’]?t\\s+|never\\s+|not\\s+|no\\s+)";
const KEYWORD = "(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)";
const REFERENCE = "(?:(?:[\\w.-]+\\/)?[\\w.-]*#\\d+|gh-\\d+|https?:\\/\\/[^\\s)]+\\/issues\\/\\d+)";
const CLOSING = new RegExp(`\\b${NEGATION}?${KEYWORD}\\b:?[ \\t]+${REFERENCE}`, "giu");

/**
 * Removes closing words that name an issue, including a wording that refuses
 * to close. The rest of the message stays. The host writes any closing line
 * itself. Nothing calls this yet.
 */
export function stripClosing(message: string): string {
  return message
    .replace(CLOSING, "")
    .replace(/^[ \t\r]*,[ \t\r]*/gmu, "")
    .replace(/[ \t\r]{2,}/gu, " ")
    .replace(/[ \t\r]+([,.;:])/gu, "$1")
    .replace(/^[ \t\r]+/gmu, "")
    .replace(/[ \t\r]+$/gmu, "");
}
