import type { ProbingBreakerStore } from "../../core/breakers.js";
import { probeAttempts } from "../../core/breakers.js";
import type {
  BreakerRecord,
  BudgetLimit,
  Clock,
  ExhaustionEvent,
  Logger,
  NewBreaker,
} from "../../core/types.js";
import type { MetricName } from "../../observability/catalogue.js";
import type { Metrics } from "../../observability/types.js";
import type { RepoRef } from "../../forge/types.js";
import type { RoleAssignment } from "../../runners/types.js";
import { decideExhaustion, scopeOf } from "../../pipeline/exhaustion.js";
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
  return endingAtProbe(breaker);
}

function endingAtProbe(breaker: NewBreaker): NewBreaker {
  return breaker.until === null && breaker.nextProbeAt !== null
    ? { ...breaker, until: breaker.nextProbeAt, nextProbeAt: null }
    : breaker;
}

/** What {@link createOnExhaustion} joins. */
export interface OnExhaustionOptions {
  readonly breakers: Pick<ProbingBreakerStore, "get" | "open" | "openIfAbsent">;
  readonly policy: ExhaustionConfig;
  readonly clock: Pick<Clock, "now">;
  readonly log: Logger;
  readonly metrics: Pick<Metrics<MetricName>, "inc">;
  /** The runners of the role in the order they would be tried, with fresh facts about each. */
  candidates(subject: {
    readonly threadKey: string;
    readonly repository?: RepoRef;
    readonly role: string;
    readonly runner: string;
    readonly assignment?: RoleAssignment;
  }): Promise<readonly RunnerAvailability[]>;
  /** What the smallest configured run that counts against a budget adds to it; null when there is none. */
  smallestRun(limit: BudgetLimit): number | null;
}

/**
 * Applies the exhaustion policy when a runner reports that it ran out, was
 * signed out or is outdated, and when a run would exceed one of Hail's own
 * budgets.
 *
 * Invariants:
 * - The breaker is stored before this resolves; an unreadable store rejects,
 *   so the job fails instead of going on without a pause.
 * - A pause only a person can end is logged as `breaker.opened` with
 *   `manual: true`; there is no operator channel in this build.
 * - However many pull requests find a budget used up at the same moment, one
 *   of them opens the pause and logs it. The others find it open.
 * - False, which stops the one pull request, only where the policy says stop,
 *   names nothing that would keep the next assignment from being refused, or
 *   where a smaller run still fits into the budget.
 */
export function createOnExhaustion(options: OnExhaustionOptions): (
  event: ExhaustionEvent,
  subject: {
    readonly threadKey: string;
    readonly repository?: RepoRef;
    readonly role: string;
    readonly runner: string;
    readonly assignment?: RoleAssignment;
  },
) => Promise<boolean> {
  const { breakers, log, metrics } = options;
  return async (event, subject) => {
    const { scope, scopeId } = scopeOf(event);
    const now = options.clock.now();
    const runners = await options.candidates(subject);
    const decision = decideExhaustion(
      event,
      {
        now,
        threadKey: subject.threadKey,
        runner: subject.runner,
        roleFailover: runners.map((runner) => runner.id),
        runners,
        downgraded: false,
        // The handlers cannot re-run a turn with cheaper settings.
        downgradeAllowed: false,
        interrupted: event.kind === "provider",
        resultValid: false,
        smallestRun: event.kind === "budget" ? options.smallestRun(event.status.limit) : null,
        probeAttempts: failedReturns(await breakers.get(scope, scopeId), now),
      },
      options.policy,
    );
    const count = (action: string): void => {
      metrics.inc("hail_budget_exhaustions_total", { scope, action });
    };
    const opened = (breaker: NewBreaker): void => {
      count(decision.action.kind);
      log.event("breaker.opened", {
        scope: breaker.scope,
        scope_id: breaker.scopeId,
        reason: breaker.reason,
        action: decision.action.kind,
        until: breaker.until?.toISOString() ?? null,
        manual: breaker.until === null,
      });
    };
    if (event.kind === "provider") {
      const breaker = breakerToOpen(event, decision);
      await breakers.open(breaker);
      opened(breaker);
      return true;
    }
    if (decision.breaker === null) {
      count("stop");
      log.event("budget.stopped", { scope, scope_id: scopeId, thread_key: subject.threadKey });
      return false;
    }
    const pause = endingAtProbe(decision.breaker);
    if (await breakers.openIfAbsent(pause, now)) opened(pause);
    return true;
  };
}
