import type { RunOutcome } from "./judgeRun.js";
import type { Read } from "./facts.js";

/** The only completion values that have a shape. Anything else was not said. */
export type Completion = "full" | "partial";

/** One part of a split, as our own rows know it. */
export interface ClosePart {
  /** Its pull request has merged. Ignored when this part carries the line. */
  readonly merged: Read<boolean>;
  /**
   * This part's own pull request carries the closing line. It does not have
   * to have merged already. Every other part does.
   */
  readonly carriesLine: boolean;
}

/** Completion and omitted work stored for each split part. */
export interface PartCompletion {
  readonly completion: Read<Completion>;
  readonly leftOut: Read<readonly string[]>;
}

/** What the host knows when it asks whether it may close the issue. */
export interface CloseFacts {
  /** Missing, timed out and crashed are `ok: false`. Only the two words count. */
  readonly completion: Read<Completion>;
  /** Only `built` and `no-change` may close. The host does not infer this. */
  readonly outcome: Read<RunOutcome>;
  /** Work the build left out. An empty list is required. */
  readonly leftOut: Read<readonly string[]>;
  /**
   * The parts of a split, or an empty list when there is no split. For a
   * parent, every part that does not carry the line has merged.
   */
  readonly parts: Read<readonly ClosePart[]>;
  /** Per-part completion facts in the same order as `parts`. */
  readonly partResults: Read<readonly PartCompletion[]>;
}

/**
 * Whether the host may write a closing line. The words are the host's.
 * `refers to` does not close the issue. Agent text never holds that line.
 */
export interface CloseRuling {
  readonly close: boolean;
  readonly words: "closing" | "refers to";
  readonly reason: string;
}

const SCAN = 100;
const CLOSING: readonly RunOutcome[] = ["built"];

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
 * The other parts of a split have merged. The part whose pull request
 * carries the line is not one of them. No parts is yes.
 */
function othersMerged(
  parts: readonly ClosePart[],
  results: readonly PartCompletion[],
): CloseRuling | null {
  if (parts.length > SCAN) {
    return refers(
      "Whether every other part has merged could not be read, so the host refers to the issue.",
    );
  }
  if (results.length !== parts.length)
    return refers("Part completion could not be read, so the host refers to the issue.");
  for (const [index, part] of parts.entries()) {
    const result = results[index];
    if (
      result === undefined ||
      !result.completion.ok ||
      result.completion.value !== "full" ||
      !result.leftOut.ok ||
      result.leftOut.value.length !== 0
    ) {
      return refers(
        "Every part must be full with nothing left out, so the host refers to the issue.",
      );
    }
    if (part.carriesLine === true) continue;
    if (!part.merged.ok || part.merged.value !== true) {
      return refers(
        "Another part has not merged, so the host writes that this refers to the issue.",
      );
    }
  }
  return null;
}

/**
 * The host writes a closing line only for `built`, with
 * nothing left out and an explicit `full` completion. On a split, every
 * other part has merged: the last part's pull request carries the line.
 * Anything else refers to the issue. Nothing calls this yet.
 */
export function mayClose(facts: CloseFacts): CloseRuling {
  if (!facts.completion.ok) {
    return refers("There is no full completion, so the host writes that this refers to the issue.");
  }
  if (facts.completion.value !== "full") {
    return refers("The completion is partial, so the host writes that this refers to the issue.");
  }
  if (!facts.outcome.ok || !CLOSING.includes(facts.outcome.value)) {
    return refers(
      "The outcome is not built or no-change, so the host writes that this refers to the issue.",
    );
  }
  if (!facts.leftOut.ok || facts.leftOut.value.length !== 0) {
    return refers("Work was left out, so the host writes that this refers to the issue.");
  }
  if (!facts.parts.ok) {
    return refers(
      "Whether every other part has merged could not be read, so the host refers to the issue.",
    );
  }
  if (!facts.partResults.ok)
    return refers("Part completion could not be read, so the host refers to the issue.");
  const blocked = othersMerged(facts.parts.value, facts.partResults.value);
  if (blocked !== null) return blocked;
  return {
    close: true,
    words: "closing",
    reason:
      "The outcome may close, nothing was left out, the completion is full, and every other part has merged, so the host writes a closing line.",
  };
}
