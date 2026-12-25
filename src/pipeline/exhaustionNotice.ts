/**
 * What humans are told when something runs out: who is notified, under which
 * idempotency key, and the wording of the one notice.
 *
 * Invariants protected here: every exhaustion notice says what ran out, what
 * was preserved and what a human can do; a breaker opened by hand is always
 * announced; notice text is built from configuration names and numbers only.
 */
import type { BreakerRecord, ExhaustionEvent } from "../core/types.js";
import type { BudgetLine } from "./budget.js";
import { scopeKey } from "./budget.js";
import type { ExhaustionConfig, ExhaustionDecision, Notify } from "./exhaustion.js";
import { ruleIdOf } from "./exhaustion.js";

/**
 * The notification for a breaker an operator opened by hand. A manual breaker
 * always produces a notice: a pause nobody was told about looks like a hang.
 */
export function manualBreakerNotify(
  breaker: Pick<BreakerRecord, "scope" | "scopeId">,
  now: Date,
  config: ExhaustionConfig = {},
): Notify {
  return {
    audience: "operator",
    event: "breaker.opened",
    key: `exhausted:${scopeKey(breaker.scope, breaker.scopeId)}:manual:${now.toISOString()}`,
    webhook: config.webhook === true,
  };
}

/** The notification for a budget that crossed its soft threshold: one warning per rule and window. */
export function warningNotify(line: BudgetLine, config: ExhaustionConfig = {}): Notify {
  const { scope } = line.limit;
  return {
    audience: scope === "thread" || scope === "run" ? "thread" : "operator",
    event: "budget.warning",
    key: line.noticeKey,
    webhook: config.webhook === true,
  };
}

/** The three things every exhaustion notice must say. */
export interface ExhaustionNotice {
  /** What stopped: the budget or runner that ran out. */
  readonly what: string;
  /** What was preserved. */
  readonly why: string;
  /** What a human can do; never empty. */
  readonly actions: readonly string[];
}

function amount(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/**
 * Writes the content of the one notice a stop or pause produces: what ran
 * out, what was preserved and how to resume. The text contains only
 * configuration names and numbers, never untrusted pull request text.
 */
export function describeExhaustion(
  event: ExhaustionEvent,
  decision: ExhaustionDecision,
  facts: { readonly workPreserved: boolean; readonly reviewTag: string },
): ExhaustionNotice {
  let what: string;
  if (event.kind === "budget") {
    const { limit, used } = event.status;
    const name = ruleIdOf(event.status) ?? `${limit.scope} ${limit.unit}`;
    what = `Budget "${name}" (${limit.unit}, ${limit.window.kind}) is used up: ${amount(used)} of ${amount(limit.limit)} spent or reserved.`;
  } else {
    what = `Runner "${event.runner}" reported ${event.reason}.`;
  }
  if (decision.action.kind === "failover") {
    what += ` Work continues on runner "${decision.action.toRunner}".`;
  }
  const why = facts.workPreserved
    ? "Unfinished changes from the interrupted run were saved and will be offered to the next run. Pushed commits and posted reviews are unaffected."
    : "No unsaved work was in progress. Pushed commits and posted reviews are unaffected.";
  const breaker = decision.breaker;
  let action: string;
  if (breaker !== null && (breaker.until !== null || breaker.nextProbeAt !== null)) {
    const when =
      breaker.until === null
        ? "when a periodic check succeeds"
        : `after ${breaker.until.toISOString()}`;
    action = `Nothing is needed: work resumes automatically ${when}. An operator can resume it earlier.`;
  } else if (event.kind === "provider") {
    action = `An operator must restore runner "${event.runner}" (sign in again, update it or add credits) and resume it.`;
  } else {
    const name = ruleIdOf(event.status);
    const which = name === null ? "this budget" : `the budget "${name}"`;
    action =
      breaker !== null
        ? `An operator must raise ${which} or resume the paused scope.`
        : `Raise or remove ${which} in the configuration, then comment \`${facts.reviewTag}\` to continue.`;
  }
  return { what, why, actions: [action] };
}
