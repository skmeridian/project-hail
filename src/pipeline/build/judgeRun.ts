import type { Read } from "./facts.js";

/**
 * How a build run ended. The host goes by this alone. Whether commits exist
 * is not a fact here, and it changes nothing.
 */
export type RunOutcome = "built" | "blocked" | "too-large" | "no-change";

/** What the host knows about one finished run. */
export interface RunFacts {
  readonly outcome: Read<RunOutcome>;
  /**
   * The reason for `blocked`, `too-large` or `no-change` is gone. Unreadable
   * is not gone.
   */
  readonly reasonGone: Read<boolean>;
  /**
   * Saved work of this run was already continued once. Unreadable is treated
   * as already continued, so it is not continued again.
   */
  readonly continued: Read<boolean>;
  /** Whether the issue is still open. An unread answer keeps saved work. */
  readonly issueOpen: Read<boolean>;
  /** A new round of this issue has started. */
  readonly newRound: Read<boolean>;
  /** When the saved patch was first preserved. */
  readonly savedAt: Read<number>;
  /** Current time and the existing `retention.preserved_work` duration, in ms. */
  readonly now: Read<number>;
  readonly preservedWorkMs: number;
}

/** What happens to the commits and the saved work. `publish` is only for `built`. */
export type RunRuling =
  | { readonly outcome: "publish"; readonly reason: string }
  | { readonly outcome: "continue"; readonly reason: string }
  | { readonly outcome: "keep"; readonly reason: string }
  | { readonly outcome: "release"; readonly reason: string }
  /** No result to go by. `mayResume` decides about the saved work. */
  | { readonly outcome: "no result"; readonly reason: string };

const OUTCOMES: readonly RunOutcome[] = ["built", "blocked", "too-large", "no-change"];

const release = (reason: string): RunRuling => ({ outcome: "release", reason });

function isOutcome(value: string): value is RunOutcome {
  return (OUTCOMES as readonly string[]).includes(value);
}

/**
 * Commits of a run that ended `blocked`, `too-large` or `no-change` are never
 * published. Saved work of that run is continued once when the reason is
 * gone, and released otherwise. A `built` run may be published. A run without
 * a readable outcome publishes nothing, and its saved work may be resumed up
 * to the attempt limit. Nothing calls this yet.
 */
export function judgeRun(facts: RunFacts): RunRuling {
  if (!facts.outcome.ok || !isOutcome(facts.outcome.value)) {
    return {
      outcome: "no result",
      reason: "The run gave no readable outcome, so nothing is published.",
    };
  }
  if (facts.outcome.value === "built") {
    return {
      outcome: "publish",
      reason: "The run ended built, so its commits may be published.",
    };
  }
  const outcome = facts.outcome.value;
  if (
    facts.reasonGone.ok &&
    facts.reasonGone.value === true &&
    facts.continued.ok &&
    facts.continued.value === false
  ) {
    return {
      outcome: "continue",
      reason: `The run ended ${outcome} and that reason is gone, so the saved work is continued once.`,
    };
  }
  if (outcome === "blocked" || outcome === "too-large") {
    if (facts.continued.ok && facts.continued.value)
      return release("The saved work was already continued once, so it is released.");
    // A retention time that makes no sense never deletes work.
    const expired =
      Number.isSafeInteger(facts.preservedWorkMs) &&
      facts.preservedWorkMs >= 0 &&
      facts.now.ok &&
      facts.savedAt.ok &&
      Number.isFinite(facts.now.value) &&
      Number.isFinite(facts.savedAt.value) &&
      facts.now.value - facts.savedAt.value >= facts.preservedWorkMs;
    if (facts.issueOpen.ok && !facts.issueOpen.value)
      return release("The issue is closed, so its saved work is released.");
    if (facts.newRound.ok && facts.newRound.value)
      return release("A new issue round started, so the previous saved work is released.");
    if (expired)
      return release("The preserved-work retention time ended, so the saved work is released.");
    return {
      outcome: "keep",
      reason:
        "The run ended blocked or too-large, so its saved work is kept until a new round, issue closure, or the preserved-work retention limit.",
    };
  }
  return release(
    `The run ended ${outcome}, so its commits are not published and the saved work is released.`,
  );
}
