import type { Job, WaitRecord } from "./types.js";

/** An open pull request that has opted in, at its current head. Read fresh by the caller. */
export interface CoveredThreadInput {
  readonly threadKey: string;
  readonly head: string;
}

/** A notice the host recorded for a thread at a head. Only a terminal notice ends a thread's work. */
export interface NoticeFact {
  readonly threadKey: string;
  readonly head: string;
  /** True when the notice hands the thread to a human: nothing more happens until someone acts. */
  readonly terminal: boolean;
}

/** Everything {@link assertCoverage} looks at. All of it is data read by the caller. */
export interface CoverageInput {
  readonly threads: readonly CoveredThreadInput[];
  readonly jobs: readonly Pick<Job, "threadKey" | "state">[];
  readonly waits: readonly Pick<WaitRecord, "threadKey" | "head" | "reason" | "expiresAt">[];
  readonly notices: readonly NoticeFact[];
  /** Heads at which the merge gate passed and nothing is left for the host to do. Absent: none is known. */
  readonly finished?: readonly CoveredThreadInput[];
  readonly now: Date;
}

/**
 * The one thing that currently carries a thread forward:
 *
 * - `job`: a job is queued or claimed for it.
 * - `wait`: it is parked at its current head on a wait that has an expiry in the future.
 * - `notice`: a terminal notice stands at its current head; a human has the next move.
 * - `finished`: the merge gate passed at its current head and a person or the code host merges. Nothing
 *   is due; an event at that head asks the gate again.
 * - `uncovered`: none of these. Nothing will ever move the thread again by itself.
 */
export type CoverageState = "job" | "wait" | "notice" | "finished" | "uncovered";

/** A repair the reconciler should make. The caller turns it into store calls. */
export type CoverageRepair =
  /** Nothing carries the thread: enqueue the step that re-derives its state. */
  | { readonly action: "enqueue"; readonly threadKey: string; readonly head: string }
  /** A wait that can never end on its own: give it an expiry. */
  | {
      readonly action: "set-wait-expiry";
      readonly threadKey: string;
      readonly head: string;
      readonly reason: string;
    }
  /** A wait decided on a head the pull request has left, or already past its expiry: take it. */
  | {
      readonly action: "take-wait";
      readonly threadKey: string;
      readonly head: string;
      readonly reason: string;
      readonly why: "stale-head" | "expired";
    };

/** The coverage of one thread. */
export interface ThreadCoverage {
  readonly threadKey: string;
  readonly head: string;
  readonly state: CoverageState;
  readonly repairs: readonly CoverageRepair[];
}

/** The result of {@link assertCoverage}. */
export interface CoverageReport {
  readonly threads: readonly ThreadCoverage[];
  /** True when no thread is uncovered and no wait needs repair. */
  readonly ok: boolean;
}

/**
 * Asserts the liveness invariant of the whole system: every opted-in open
 * pull request is in exactly one of four states (a job queued or claimed, a
 * wait WITH an expiry, a terminal notice at its current head, or finished at
 * it), and says what to repair when it is not. Pure: the reconciler reads the
 * inputs and applies the repairs.
 *
 * Rules:
 * - The state is the first that applies, in the order job, wait, notice,
 *   finished, so each thread has exactly one.
 * - A wait counts only at the thread's current head, with an expiry that has
 *   not passed. A wait with no expiry is never coverage: it could wait for an
 *   event that never comes.
 * - A notice counts only when terminal and at the current head; a head move
 *   voids it.
 * - A finish counts only at the current head, like a notice.
 * - Unknown threads in `jobs`, `waits`, `notices` and `finished` are ignored: this
 *   function only vouches for the threads it was given.
 */
export function assertCoverage(input: CoverageInput): CoverageReport {
  const nowMs = input.now.getTime();
  const threads = input.threads.map((thread): ThreadCoverage => {
    const { threadKey, head } = thread;
    const repairs: CoverageRepair[] = [];
    const hasJob = input.jobs.some(
      (job) => job.threadKey === threadKey && (job.state === "queued" || job.state === "claimed"),
    );

    let hasWait = false;
    for (const wait of input.waits) {
      if (wait.threadKey !== threadKey) continue;
      const base = { threadKey, head: wait.head, reason: wait.reason };
      if (wait.head !== head) {
        repairs.push({ action: "take-wait", ...base, why: "stale-head" });
      } else if (wait.expiresAt === null) {
        repairs.push({ action: "set-wait-expiry", ...base });
      } else if (wait.expiresAt.getTime() <= nowMs) {
        repairs.push({ action: "take-wait", ...base, why: "expired" });
      } else {
        hasWait = true;
      }
    }

    const hasNotice = input.notices.some(
      (notice) => notice.threadKey === threadKey && notice.head === head && notice.terminal,
    );

    const isFinished = (input.finished ?? []).some(
      (at) => at.threadKey === threadKey && at.head === head,
    );

    const state: CoverageState = hasJob
      ? "job"
      : hasWait
        ? "wait"
        : hasNotice
          ? "notice"
          : isFinished
            ? "finished"
            : "uncovered";
    // A wait that only lacks an expiry is repaired in place; anything else needs a job.
    const repairable = repairs.some((repair) => repair.action === "set-wait-expiry");
    if (state === "uncovered" && !repairable) repairs.push({ action: "enqueue", threadKey, head });
    return { threadKey, head, state, repairs };
  });
  return { threads, ok: threads.every((thread) => thread.repairs.length === 0) };
}
