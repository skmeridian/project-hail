import type { Read } from "./facts.js";

/** What the host knows about one attempt, a hold, or a cancel. */
export interface AttemptFacts {
  /** Failed attempts already recorded, including this attempt. */
  readonly failedAttempts: number;
  /** Total attempt limit. */
  readonly maxAttempts: number;
  /** A person cancelled while the build was running. */
  readonly cancelled: Read<boolean>;
  /**
   * Why the issue is held or waiting, or null when it is not. The text is
   * the reason it carries.
   */
  readonly waiting: Read<string | null>;
  /** The failure reason of the previous attempt, or null when there was none. */
  readonly previous: Read<string | null>;
  /** This attempt's failure reason, or null when it did not fail. */
  readonly failed: Read<string | null>;
}

/** Whether the attempt goes on, is skipped without taking the slot, or stops. */
export type AttemptRuling =
  | { readonly outcome: "clear"; readonly reason: string }
  | { readonly outcome: "retry"; readonly reason: string }
  | { readonly outcome: "skip"; readonly blocks: false; readonly reason: string }
  | {
      readonly outcome: "stop";
      readonly free: true;
      readonly notice: true;
      readonly reason: string;
    };

const stop = (reason: string): AttemptRuling => ({
  outcome: "stop",
  free: true,
  notice: true,
  reason,
});

const skip = (reason: string): AttemptRuling => ({ outcome: "skip", blocks: false, reason });

/** A reason the host stored: one line, not empty, not a whole page. */
function reasonOf(
  value: string | null,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  if (value === null) return { ok: true, value: null };
  if (value === "" || value !== value.trim() || value.length > 200 || /[\r\n]/u.test(value)) {
    return { ok: false };
  }
  return { ok: true, value };
}

/**
 * The same failure reason twice in a row stops and frees the slot. A held or
 * waiting issue does not take the slot and keeps its reason. A cancel during
 * a build stops it and frees the slot. Nothing calls this yet.
 */
export function judgeAttempt(facts: AttemptFacts): AttemptRuling {
  if (!facts.cancelled.ok)
    return stop("A cancel could not be read, so this stops and the slot is free.");
  if (facts.cancelled.value) return stop("Cancelled, so this stops and the slot is free.");
  if (!facts.waiting.ok)
    return skip("Whether it is held could not be read, so it does not take the slot.");
  const waiting = reasonOf(facts.waiting.value);
  if (!waiting.ok)
    return skip("Whether it is held could not be read, so it does not take the slot.");
  if (waiting.value !== null) {
    return skip(waiting.value.endsWith(".") ? waiting.value : `${waiting.value}.`);
  }
  if (
    !Number.isSafeInteger(facts.failedAttempts) ||
    facts.failedAttempts < 0 ||
    !Number.isSafeInteger(facts.maxAttempts) ||
    facts.maxAttempts < 1
  )
    return stop("The attempt count could not be read, so this stops.");
  if (facts.failedAttempts >= facts.maxAttempts)
    return stop("The total attempt limit is reached, so this stops and the slot is free.");
  if (!facts.failed.ok)
    return stop("The failure could not be read, so this stops and the slot is free.");
  if (!facts.previous.ok) {
    return stop("The previous failure could not be read, so this stops and the slot is free.");
  }
  const failed = reasonOf(facts.failed.value);
  const previous = reasonOf(facts.previous.value);
  if (!failed.ok || !previous.ok) {
    return stop("The failure could not be read, so this stops and the slot is free.");
  }
  if (failed.value === null)
    return { outcome: "clear", reason: "It is not held and it did not fail." };
  if (previous.value === null) return { outcome: "retry", reason: "It failed once." };
  if (previous.value === failed.value) {
    return stop("The same failure happened twice, so this stops and the slot is free.");
  }
  return { outcome: "retry", reason: "The failure is not the one from before." };
}

/**
 * Whether uncommitted work may be resumed. `max` is `build.attempts`. A
 * resume counts as an attempt. Nothing calls this yet.
 */
export function mayResume(
  resumed: number,
  max: number,
): { readonly resume: boolean; readonly reason: string } {
  if (!Number.isSafeInteger(resumed) || resumed < 0 || !Number.isSafeInteger(max) || max < 1) {
    return { resume: false, reason: "The attempt limit is not usable." };
  }
  if (resumed >= max) {
    return {
      resume: false,
      reason: "Uncommitted work was resumed up to the limit, so this stops.",
    };
  }
  return { resume: true, reason: "Uncommitted work can be resumed." };
}

/** One part of a split, in order, as our own rows know it. */
export interface PartLink {
  readonly number: number;
  /** A finished build is stored for this part. */
  readonly built: Read<boolean>;
  /** Its pull request has merged. */
  readonly merged: Read<boolean>;
  /** It failed, or its pull request was closed without a merge. */
  readonly failed: Read<boolean>;
  /** Plan premise already-done with evidence, or completed no-change/full. */
  readonly nothingLeft: Read<boolean>;
}

/** What the host does with one part. A stored build is not built again. */
export type PartOutcome = "build" | "plan again" | "check again" | "wait" | "stop" | "done";

/** One part's ruling. `notice` is true for the one stop that tells a person. */
export interface PartRuling {
  readonly number: number;
  readonly outcome: PartOutcome;
  readonly notice: boolean;
  readonly blocks: false;
  readonly reason: string;
}

const issueNumber = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

/**
 * Walks the parts in order. A part waits for the merge of the earlier part.
 * Each part that is not built yet is planned again when the base has moved.
 * A stored build is checked again, not built again. A part that failed, or
 * was closed without a merge, stops the rest with one notice. Nothing calls
 * this yet.
 */
export function judgeParts(
  parts: readonly PartLink[],
  baseMoved: Read<boolean>,
): readonly PartRuling[] {
  const rulings: PartRuling[] = [];
  let rest: "go" | "wait" | "stop" = "go";
  let waitFor = 0;
  let noticed = false;
  const count = Math.min(parts.length, 100);
  for (let index = 0; index < count; index += 1) {
    const part = parts[index];
    if (part === undefined) continue;
    const named = String(part.number);
    const stopHere = (reason: string): void => {
      const notice = !noticed;
      rulings.push({ number: part.number, outcome: "stop", notice, blocks: false, reason });
      if (notice) noticed = true;
    };
    if (
      !issueNumber(part.number) ||
      !part.failed.ok ||
      !part.merged.ok ||
      !part.built.ok ||
      !part.nothingLeft.ok
    ) {
      rest = "stop";
      stopHere(`Part ${named} could not be read, so the rest stops.`);
      continue;
    }
    if (part.failed.value) {
      rest = "stop";
      stopHere(`Issue ${named} failed or was closed without a merge, so the rest stops.`);
      continue;
    }
    if (part.nothingLeft.value) {
      rulings.push({
        number: part.number,
        outcome: "done",
        notice: false,
        blocks: false,
        reason: "Nothing is left to do for this part, so it counts as done.",
      });
      continue;
    }
    if (rest === "stop") {
      rulings.push({
        number: part.number,
        outcome: "stop",
        notice: false,
        blocks: false,
        reason: "An earlier part failed or was closed without a merge, so the rest stops.",
      });
      continue;
    }
    if (part.merged.value) {
      rulings.push({
        number: part.number,
        outcome: "done",
        notice: false,
        blocks: false,
        reason: "It has merged, so it is not built again.",
      });
      continue;
    }
    if (rest === "wait") {
      rulings.push({
        number: part.number,
        outcome: "wait",
        notice: false,
        blocks: false,
        reason: `It waits for the pull request of issue ${String(waitFor)} to merge, and it does not block the issues behind it.`,
      });
      continue;
    }
    if (!baseMoved.ok) {
      rulings.push({
        number: part.number,
        outcome: "wait",
        notice: false,
        blocks: false,
        reason: "The base could not be read, so nothing is built.",
      });
      rest = "wait";
      waitFor = part.number;
      continue;
    }
    if (part.built.value) {
      const outcome = baseMoved.value ? "check again" : "wait";
      const reason = baseMoved.value
        ? "The base moved, so the stored build is checked again and is not built again."
        : "It is already built, so it waits to merge and is not built again.";
      rulings.push({ number: part.number, outcome, notice: false, blocks: false, reason });
      rest = "wait";
      waitFor = part.number;
      continue;
    }
    const outcome = baseMoved.value ? "plan again" : "build";
    const reason = baseMoved.value
      ? "The base moved, so this part is planned again on the new base."
      : "This part can be built.";
    rulings.push({ number: part.number, outcome, notice: false, blocks: false, reason });
    rest = "wait";
    waitFor = part.number;
  }
  if (parts.length > count) {
    const last = parts[count];
    rulings.push({
      number: last?.number ?? 0,
      outcome: "stop",
      notice: !noticed,
      blocks: false,
      reason: "Not every part could be read, so the rest stops.",
    });
  }
  return rulings;
}
