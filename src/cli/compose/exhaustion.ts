import type { ProbingBreakerStore } from "../../core/breakers.js";
import { probeAttempts } from "../../core/breakers.js";
import type {
  BreakerRecord,
  Clock,
  ExhaustionEvent,
  Logger,
  NewBreaker,
} from "../../core/types.js";
import { decideExhaustion } from "../../pipeline/exhaustion.js";
import type {
  ExhaustionConfig,
  ExhaustionDecision,
  RunnerAvailability,
} from "../../pipeline/exhaustion.js";

type ProviderEvent = ExhaustionEvent & { readonly kind: "provider" };

/**
 * How many pauses in a row a runner has just come back from without
 * recovering. A pause counts when the runner failed again within that
 * pause's own length after it ended; a later failure starts from zero.
 */
export function failedReturns(previous: BreakerRecord | null, now: Date): number {
  if (previous?.until == null) return 0;
  const length = previous.until.getTime() - previous.openedAt.getTime();
  const since = now.getTime() - previous.until.getTime();
  return since >= 0 && since <= length ? probeAttempts(previous) + 1 : 0;
}

/**
 * The breaker to store for a provider-side exhaustion.
 *
 * Invariants:
 * - There is always one. A decision without a breaker (a configured `stop`)
 *   becomes a pause of the runner that a person ends, because assignment
 *   reads only breakers and would otherwise choose the same runner again.
 * - Every pause that waits for a probe ends at the probe's time instead:
 *   nothing in this build runs probes, so the next ordinary run is the
 *   probe, and a repeated failure lengthens the pause.
 */
export function breakerToOpen(event: ProviderEvent, decision: ExhaustionDecision): NewBreaker {
  const { breaker } = decision;
  if (breaker === null) {
    return {
      scope: "runner",
      ...{ scopeId: event.runner, reason: event.reason },
      ...{ until: null, nextProbeAt: null, detail: { code: `provider-${event.reason}` } },
    };
  }
  return breaker.until === null && breaker.nextProbeAt !== null
    ? { ...breaker, until: breaker.nextProbeAt, nextProbeAt: null }
    : breaker;
}

/** What {@link createOnExhaustion} joins. */
export interface OnExhaustionOptions {
  readonly breakers: Pick<ProbingBreakerStore, "get" | "open">;
  readonly policy: ExhaustionConfig;
  readonly clock: Pick<Clock, "now">;
  readonly log: Logger;
  /** The role's other runners in the order they would be tried, with fresh facts about each. */
  candidates(subject: {
    readonly threadKey: string;
    readonly role: string;
  }): Promise<readonly RunnerAvailability[]>;
}

/**
 * Applies the exhaustion policy when a runner reports that it ran out, was
 * signed out or is outdated.
 *
 * Invariants: the breaker is stored before this resolves; an unreadable
 * store rejects, so the job fails instead of going on without a pause. A
 * pause only a person can end is logged as `breaker.opened` with
 * `manual: true`; there is no operator channel in this build.
 */
export function createOnExhaustion(
  options: OnExhaustionOptions,
): (
  event: ExhaustionEvent,
  subject: { readonly threadKey: string; readonly role: string },
) => Promise<void> {
  return async (event, subject) => {
    if (event.kind !== "provider") {
      throw new Error("only provider exhaustion reaches the runner policy");
    }
    const now = options.clock.now();
    const runners = await options.candidates(subject);
    const decision = decideExhaustion(
      event,
      {
        now,
        threadKey: subject.threadKey,
        runner: event.runner,
        roleFailover: runners.map((runner) => runner.id),
        runners,
        downgraded: false,
        // The handlers cannot re-run a turn with cheaper settings.
        downgradeAllowed: false,
        interrupted: true,
        resultValid: false,
        probeAttempts: failedReturns(await options.breakers.get("runner", event.runner), now),
      },
      options.policy,
    );
    const breaker = breakerToOpen(event, decision);
    await options.breakers.open(breaker);
    options.log.event("breaker.opened", {
      scope: breaker.scope,
      scope_id: breaker.scopeId,
      reason: breaker.reason,
      action: decision.action.kind,
      until: breaker.until?.toISOString() ?? null,
      manual: breaker.until === null,
    });
  };
}
