/**
 * Breakers as assignment uses them. A breaker is an open pause on a runner or
 * on a wider scope, stored in Postgres behind the core `BreakerStore` so every
 * worker on every host sees the same pauses. This module reads them, decides
 * which ones block a given runner, and turns a classified run failure into
 * the event the exhaustion policy decides on. The policy itself, and the
 * breaker it opens, belong to the budget module; nothing here opens one.
 * The decisions are pure; the only IO is the one store read in {@link readBreakers}.
 *
 * A breaker affects agent work only. Nothing here is consulted for ingest or
 * for short jobs.
 */
import type { BreakerRecord, BreakerStore, ExhaustionEvent } from "../core/types.js";
import type { FailureVerdict } from "./types.js";

/** The thread an assignment is for; selects which thread and repository breakers apply. */
export interface ThreadSubject {
  readonly threadKey: string;
  readonly repo: string;
}

/**
 * True while a breaker is in force: no end time (a probe or a human ends it),
 * or an end time still ahead. A breaker whose probe is due still blocks
 * ordinary work; only the probe itself may run.
 */
export function isOpen(breaker: BreakerRecord, now: Date): boolean {
  return breaker.until === null || breaker.until.getTime() > now.getTime();
}

/**
 * Keeps the breakers that can affect one thread's agent work: every runner
 * and global breaker, and the repository and thread breakers that name this
 * thread. A breaker for another thread or repository must never pause this one.
 */
export function relevantBreakers(
  breakers: readonly BreakerRecord[],
  subject: ThreadSubject,
  now: Date,
): BreakerRecord[] {
  return breakers.filter((breaker) => {
    if (!isOpen(breaker, now)) return false;
    if (breaker.scope === "repo") return breaker.scopeId === subject.repo;
    if (breaker.scope === "thread") return breaker.scopeId === subject.threadKey;
    return breaker.scope === "runner" || breaker.scope === "global";
  });
}

/**
 * Reads the open breakers for one thread, fresh from the store. A store error
 * propagates; {@link assignFromStore} in `assignment.ts` turns it into a pause.
 */
export async function readBreakers(
  store: BreakerStore,
  subject: ThreadSubject,
  now: Date,
): Promise<BreakerRecord[]> {
  return relevantBreakers(await store.listOpen(now, subject), subject, now);
}

/**
 * The breaker that pauses a runner, or `undefined` when it may run. Any
 * breaker that is not runner-scoped (global, repository, thread) pauses every
 * runner; callers pass only breakers relevant to the thread. A wider scope is
 * reported first because resuming the runner would not help.
 */
export function pauseFor(
  breakers: readonly BreakerRecord[],
  runnerId: string,
): BreakerRecord | undefined {
  return (
    breakers.find((breaker) => breaker.scope !== "runner") ??
    breakers.find((breaker) => breaker.scope === "runner" && breaker.scopeId === runnerId)
  );
}

/**
 * Turns a classified run failure into the event the exhaustion policy decides
 * on, or `null` when the failure is not exhaustion. `capacity`, `launch` and
 * ordinary failures are never exhaustion: they are retried or reported, and
 * must not pause a runner. A local runner has no usage window, so a
 * `usage-exhausted` report from one is not exhaustion either.
 */
export function exhaustionEventFor(
  runnerId: string,
  failure: FailureVerdict,
  local: boolean,
): ExhaustionEvent | null {
  const reason = failure.class;
  if (reason !== "usage-exhausted" && reason !== "auth" && reason !== "outdated") return null;
  if (local && reason === "usage-exhausted") return null;
  return {
    kind: "provider",
    runner: runnerId,
    reason,
    ...(failure.resetAt === undefined ? {} : { resetAt: failure.resetAt }),
  };
}

/**
 * Resumes a runner by hand: closes its breaker.
 *
 * @returns false when nothing was open, so a repeated resume is harmless.
 */
export function resumeRunner(
  store: BreakerStore,
  runnerId: string,
  actor: string,
): Promise<boolean> {
  return store.close("runner", runnerId, actor);
}
