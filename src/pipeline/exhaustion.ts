/**
 * The exhaustion policy: one pure decision for everything that can run out.
 *
 * Two things run out: Hail's own configured budgets, and a provider's
 * subscription window, credits or sign-in. Both arrive here as an
 * `ExhaustionEvent`, and `decideExhaustion` picks the first applicable step
 * of an ordered list: fail over, downgrade, pause or stop.
 *
 * Invariants protected here: capacity errors are never exhaustion; a run
 * that already produced a valid result is completed, not repeated; a stop or
 * pause yields exactly one notice per scope and window; a pause yields no
 * per-job notices and spends no job attempts; a pause only a human can end is
 * always announced; a review role is paused rather than downgraded; a
 * failover away from an exhausted runner also pauses that runner, so it is
 * not assigned again while it is still exhausted; a failover away from a
 * signed-out or outdated runner pauses it until an operator resumes it and
 * tells the operator exactly once, because no probe or clock can repair it.
 */
import type { ProbeSchedule } from "../core/breakers.js";
import { DEFAULT_PROBE_SCHEDULE, nextProbeAt } from "../core/breakers.js";
import type {
  BudgetScope,
  BudgetStatus,
  ExhaustionAction,
  ExhaustionEvent,
  NewBreaker,
  PauseUntil,
} from "../core/types.js";
import { scopeKey, windowBounds } from "./budget.js";

/** The provider-side reasons that count as exhaustion. */
export type ProviderReason = (ExhaustionEvent & { kind: "provider" })["reason"];

/**
 * A runner's classified failure together with where the classification came
 * from. A breaker pauses a runner for everyone, so the evidence must be the
 * runner's own word, not something an agent happened to print.
 */
export interface FailureEvidence {
  /** The runner's failure class. */
  readonly class: string;
  readonly resetAt?: Date;
  /**
   * Where the class was read: the tool's own error channel, its final error
   * event, or anything else (ordinary output, a file the agent printed).
   */
  readonly source: "error-channel" | "final-event" | "other";
  /** The run ended by itself; it was not killed by a watchdog, a timeout or the host. */
  readonly selfExited: boolean;
  /**
   * What an `auth` failure was about. `forge` means the agent could not reach
   * the code host (it has no credentials for it by design), which says
   * nothing about the runner's own sign-in.
   */
  readonly authTarget?: "provider" | "forge";
}

/**
 * Turns a runner's failure into an exhaustion event, or `null` when it is not
 * exhaustion. `capacity` (provider overloaded, local model not loaded) is
 * transient: it is retried with backoff and never opens a breaker. Unknown
 * classes are not exhaustion either.
 *
 * False trips are refused: the class must come from the tool's own error
 * channel or final error event on a run that exited by itself, and an auth
 * failure against the code host never counts against the runner.
 */
export function providerEvent(runner: string, failure: FailureEvidence): ExhaustionEvent | null {
  const reason = failure.class;
  if (reason !== "usage-exhausted" && reason !== "auth" && reason !== "outdated") return null;
  if (failure.source === "other" || !failure.selfExited) return null;
  if (reason === "auth" && failure.authTarget === "forge") return null;
  const reset = failure.resetAt === undefined ? {} : { resetAt: failure.resetAt };
  return { kind: "provider", runner, reason, ...reset };
}

/** One configured step of an exhaustion policy. */
export type ExhaustionStep =
  | {
      readonly do: "failover";
      /** Runner ids to try, in order. Defaults to the role's failover list. */
      readonly runners?: readonly string[];
    }
  | { readonly do: "downgrade"; readonly model?: string; readonly effort?: string }
  | { readonly do: "pause"; readonly until: PauseUntil }
  | { readonly do: "stop" };

/** Names the ordered step lists: one per provider reason and one per budget scope. */
export type PolicyKey = `provider.${ProviderReason}` | `budget.${BudgetScope}`;

/** Operator configuration of the exhaustion policy. Anything omitted uses the default. */
export interface ExhaustionConfig {
  /** Ordered steps per kind of event; the first applicable step wins. */
  readonly policies?: Partial<Record<PolicyKey, readonly ExhaustionStep[]>>;
  /** Ordered steps for one budget rule, by rule id; overrides the scope's list. */
  readonly rulePolicies?: Readonly<Record<string, readonly ExhaustionStep[]>>;
  /** Spacing of re-probes when no reset time is known. */
  readonly probe?: ProbeSchedule;
  /** Also send stops and pauses to the configured outbound webhook. */
  readonly webhook?: boolean;
}

/** The reason code on every breaker that one of Hail's own budgets opened. */
export const BUDGET_PAUSE = "budget";

const RESET: ExhaustionStep = { do: "pause", until: { kind: "reset" } };
const MANUAL: ExhaustionStep = { do: "pause", until: { kind: "manual" } };

/**
 * The built-in policies. Provider usage runs out: fail over if a runner is
 * configured for it, else pause until the provider resets. A thread's budget
 * runs out: stop with one notice. The global budget runs out: pause all agent
 * work; ingest and short jobs keep running.
 */
export const DEFAULT_POLICIES: Readonly<Record<PolicyKey, readonly ExhaustionStep[]>> = {
  "provider.usage-exhausted": [{ do: "failover" }, RESET],
  "provider.auth": [{ do: "failover" }, MANUAL],
  "provider.outdated": [{ do: "failover" }, MANUAL],
  "budget.run": [{ do: "stop" }],
  "budget.thread": [{ do: "stop" }],
  "budget.runner": [{ do: "failover" }, RESET, { do: "stop" }],
  "budget.repo": [RESET, { do: "stop" }],
  "budget.global": [RESET, MANUAL],
};

/** Whether a runner could take over a role right now. The caller computes each fact fresh. */
export interface RunnerAvailability {
  readonly id: string;
  /** A breaker is open for this runner. */
  readonly paused: boolean;
  /** The runner can enforce at least what the role requires. */
  readonly meetsMinEnforcement: boolean;
  /** No budget that applies to this runner is exhausted. */
  readonly hasBudget: boolean;
  /** The model this runner would use is at or above the role's model floor. */
  readonly meetsModelFloor: boolean;
}

/** The facts the decision needs besides the event. */
export interface ExhaustionState {
  readonly now: Date;
  /** The pull request the work is for. A pause of its repository is opened through it. */
  readonly threadKey: string;
  /** The runner that was running, or about to run, the role. */
  readonly runner: string;
  /** The role's configured failover list, in order. */
  readonly roleFailover: readonly string[];
  /** Availability of every runner that may be named in a failover list. */
  readonly runners: readonly RunnerAvailability[];
  /** The work is already running with downgraded settings. */
  readonly downgraded: boolean;
  /**
   * Whether the role may run on cheaper settings at all. False for review
   * roles: a weaker reviewer silently lowers the bar, so review waits
   * (pause) rather than downgrades.
   */
  readonly downgradeAllowed: boolean;
  /** A run was in flight when the event happened. */
  readonly interrupted: boolean;
  /** The run produced a valid result block before it was interrupted. */
  readonly resultValid: boolean;
  /**
   * What the smallest run that counts against the refused budget adds to it,
   * in the budget's unit. Null or absent when nobody knows: then the budget
   * counts as used up for everybody.
   */
  readonly smallestRun?: number | null;
  /** Failed probes of the breaker already open for this scope, if any. */
  readonly probeAttempts: number;
}

/** Who is told, and under which idempotency key. */
export interface Notify {
  /** `thread`: one notice on the pull request. `operator`: operator channel. `log`: log only. */
  readonly audience: "thread" | "operator" | "log";
  /** Dotted lowercase log event name. */
  readonly event: string;
  /** Idempotency key of the notice; `null` when there is none to post. */
  readonly key: string | null;
  /** Also deliver to the outbound webhook. */
  readonly webhook: boolean;
}

/** What `decideExhaustion` returns: the chosen action and everything needed to carry it out. */
export interface ExhaustionDecision {
  /** The action. `complete` means the interrupted run already has a valid result: finish it. */
  readonly action: ExhaustionAction | { readonly kind: "complete" };
  /**
   * The breaker the host must open, with the end time or first probe time
   * already resolved; `null` when there is none.
   *
   * For a pause it covers the paused scope: jobs in it are re-queued without
   * spending an attempt. For a failover away from an exhausted runner it is a
   * runner breaker on the runner being left: assignment reads only breakers,
   * so without one the very next assignment would pick the exhausted runner
   * again. After usage ran out it ends at the stated reset time, else when
   * a probe succeeds. After `auth` or `outdated` it is manual: only an
   * operator resume ends it.
   */
  readonly breaker: NewBreaker | null;
  readonly notify: Notify;
  /**
   * True when a run was cut short without a valid result: the host must
   * capture the workspace's uncommitted and unpushed changes as preserved
   * work before the workspace is released.
   */
  readonly preserveWork: boolean;
}

/** The id of the budget rule behind a status, when the status came from a named rule. */
export function ruleIdOf(status: BudgetStatus): string | null {
  const limit: object = status.limit;
  return "id" in limit && typeof limit.id === "string" ? limit.id : null;
}

/** The policy list name for an event. */
export function policyKeyFor(event: ExhaustionEvent): PolicyKey {
  return event.kind === "budget"
    ? `budget.${event.status.limit.scope}`
    : `provider.${event.reason}`;
}

/** The ordered steps that apply to an event: rule override, then configured list, then default. */
export function stepsFor(
  event: ExhaustionEvent,
  config: ExhaustionConfig,
): readonly ExhaustionStep[] {
  if (event.kind === "budget") {
    const id = ruleIdOf(event.status);
    const forRule = id === null ? undefined : config.rulePolicies?.[id];
    if (forRule !== undefined) return forRule;
  }
  const key = policyKeyFor(event);
  return config.policies?.[key] ?? DEFAULT_POLICIES[key];
}

interface Scope {
  readonly scope: BudgetScope;
  readonly scopeId: string;
}

/** The scope an event exhausts: the budget's own, or the reporting runner. */
export function scopeOf(event: ExhaustionEvent): Scope {
  return event.kind === "budget"
    ? { scope: event.status.limit.scope, scopeId: event.status.limit.scopeId ?? "" }
    : { scope: "runner", scopeId: event.runner };
}

/** A stable lowercase code for what ran out, for example `budget-per-pr-tokens` or `provider-auth`. */
export function reasonCode(event: ExhaustionEvent): string {
  return event.kind === "budget"
    ? `budget-${ruleIdOf(event.status) ?? event.status.limit.unit}`
    : `provider-${event.reason}`;
}

type Chosen = Pick<ExhaustionDecision, "action" | "breaker">;

/**
 * Whether a refused run is itself the reason, and others may still run: with
 * nothing spent no pause makes it fit, and with something left that is enough
 * for a smaller run a pause would stop those too.
 */
function onlyThisRun({ used, limit }: BudgetStatus, smallestRun: number | null): boolean {
  if (used <= 0) return true;
  return used < limit.limit && smallestRun !== null && used + smallestRun <= limit.limit;
}

function pause(
  until: PauseUntil,
  event: ExhaustionEvent,
  state: ExhaustionState,
  config: ExhaustionConfig,
): Chosen | null {
  const { scope, scopeId } = scopeOf(event);
  // A single run cannot be paused: its budget is spent.
  if (scope === "run") return null;
  if (event.kind === "budget" && onlyThisRun(event.status, state.smallestRun ?? null)) return null;
  const now = state.now.getTime();
  let end: Date | null = null;
  let probeAt: Date | null = null;
  if (until.kind === "duration") {
    end = new Date(now + until.ms);
  } else if (until.kind === "reset") {
    const stated = event.kind === "budget" ? event.status.resetsAt : (event.resetAt ?? null);
    if (stated !== null && stated.getTime() > now) {
      end = stated;
    } else if (event.kind === "budget" && event.status.limit.window.kind !== "rolling") {
      // A per-pull-request budget never resets, so "until reset" does not apply.
      return null;
    } else {
      // No reset time is known (or a rolling window frees up gradually): probe with backoff.
      probeAt = nextProbeAt(state.now, state.probeAttempts, config.probe ?? DEFAULT_PROBE_SCHEDULE);
    }
  }
  return {
    action: { kind: "pause", scope, ...(scopeId === "" ? {} : { scopeId }), until },
    breaker: {
      ...(scope === "repo" ? { scope, threadKey: state.threadKey } : { scope }),
      scopeId,
      reason: event.kind === "budget" ? BUDGET_PAUSE : event.reason,
      until: end,
      nextProbeAt: probeAt,
      detail: { code: reasonCode(event), probeAttempts: state.probeAttempts },
    },
  };
}

/**
 * The breaker that keeps an exhausted runner out of assignment after a
 * failover. Usage ran out: until the stated reset when one is known and
 * ahead, else until a probe succeeds. Signed out or outdated: manual, with
 * no end time and no probe, because only a person can sign in or update the
 * tool; a probing breaker would send work back to a runner that is still
 * broken, or close on a probe that proves nothing. `null` when what ran out
 * is not a runner (a thread budget, say): then no runner is exhausted and
 * none may be paused for it.
 */
function exhaustedRunnerBreaker(
  event: ExhaustionEvent,
  state: ExhaustionState,
  config: ExhaustionConfig,
): Chosen["breaker"] {
  const { scope, scopeId } = scopeOf(event);
  if (scope !== "runner") return null;
  // A runner budget rule without a scope id applies to each runner separately.
  const runner = scopeId === "" ? state.runner : scopeId;
  const detail = { code: reasonCode(event), probeAttempts: state.probeAttempts, failover: true };
  if (needsOperator(event)) {
    return {
      scope: "runner",
      scopeId: runner,
      reason: event.reason,
      until: null,
      nextProbeAt: null,
      detail,
    };
  }
  const now = state.now.getTime();
  const stated = event.kind === "budget" ? event.status.resetsAt : (event.resetAt ?? null);
  const until = stated !== null && stated.getTime() > now ? stated : null;
  const probe = config.probe ?? DEFAULT_PROBE_SCHEDULE;
  return {
    scope: "runner",
    scopeId: runner,
    reason: event.kind === "budget" ? BUDGET_PAUSE : event.reason,
    until,
    nextProbeAt: until === null ? nextProbeAt(state.now, state.probeAttempts, probe) : null,
    detail,
  };
}

/**
 * True when the runner cannot come back by itself: it is signed out, its key
 * was revoked, or the tool is too old. Usage running out is different: it
 * ends with the provider's window.
 */
function needsOperator(
  event: ExhaustionEvent,
): event is ExhaustionEvent & { kind: "provider"; reason: "auth" | "outdated" } {
  return event.kind === "provider" && event.reason !== "usage-exhausted";
}

/** A breaker only an operator can end: no end time and no probe. */
function isManual(breaker: Chosen["breaker"]): boolean {
  return breaker !== null && breaker.until === null && breaker.nextProbeAt === null;
}

function stop(event: ExhaustionEvent): Chosen {
  const { scope, scopeId } = scopeOf(event);
  const id = scopeId === "" ? {} : { scopeId };
  return { action: { kind: "stop", scope, ...id, reason: reasonCode(event) }, breaker: null };
}

function applyStep(
  step: ExhaustionStep,
  event: ExhaustionEvent,
  state: ExhaustionState,
  config: ExhaustionConfig,
): Chosen | null {
  switch (step.do) {
    case "failover": {
      const target = (step.runners ?? state.roleFailover)
        .filter((id) => id !== state.runner)
        .map((id) => state.runners.find((runner) => runner.id === id))
        .find(
          (r) =>
            r !== undefined &&
            !r.paused &&
            r.meetsMinEnforcement &&
            r.meetsModelFloor &&
            r.hasBudget,
        );
      if (target === undefined) return null;
      return {
        action: { kind: "failover", toRunner: target.id },
        breaker: exhaustedRunnerBreaker(event, state, config),
      };
    }
    case "downgrade": {
      // A signed-out or outdated runner is just as broken on a cheaper model.
      if (event.kind === "provider" && event.reason !== "usage-exhausted") return null;
      if (!state.downgradeAllowed || state.downgraded) return null;
      if (step.model === undefined && step.effort === undefined) return null;
      const model = step.model === undefined ? {} : { model: step.model };
      const effort = step.effort === undefined ? {} : { effort: step.effort };
      return { action: { kind: "downgrade", ...model, ...effort }, breaker: null };
    }
    case "pause":
      return pause(step.until, event, state, config);
    case "stop":
      return stop(event);
  }
}

/**
 * The idempotency key of the one notice for an exhausted scope: one per scope
 * and window, whichever rule of that scope ran out. A provider outage has no
 * window of its own, so it is keyed by UTC day.
 */
export function exhaustionNoticeKey(event: ExhaustionEvent, now: Date): string {
  const { scope, scopeId } = scopeOf(event);
  const windowId =
    event.kind === "budget"
      ? windowBounds(event.status.limit.window, now).id
      : now.toISOString().slice(0, 10);
  return `exhausted:${scopeKey(scope, scopeId)}:${windowId}`;
}

function notifyFor(
  chosen: Chosen,
  event: ExhaustionEvent,
  state: ExhaustionState,
  config: ExhaustionConfig,
): Notify {
  const webhook = config.webhook === true;
  const key = exhaustionNoticeKey(event, state.now);
  const log = (name: string): Notify => ({
    audience: "log",
    event: name,
    key: null,
    webhook: false,
  });
  switch (chosen.action.kind) {
    case "complete":
      return log("run.completed-despite-exhaustion");
    case "failover":
      // Work moved on, but the runner left behind now waits for a person:
      // that is announced once, under the same per-opening key as any other
      // manual pause. A failover whose breaker ends by itself is log-only.
      return isManual(chosen.breaker)
        ? {
            audience: "operator",
            event: "assignment.failover",
            key: `${key}:manual:${state.now.toISOString()}`,
            webhook,
          }
        : log("assignment.failover");
    case "downgrade":
      return log("assignment.downgrade");
    case "pause": {
      // A pause only a human can end must always be announced: its key is
      // unique per opening, so no earlier notice can suppress it.
      const unique = isManual(chosen.breaker) ? `${key}:manual:${state.now.toISOString()}` : key;
      return { audience: "operator", event: "breaker.opened", key: unique, webhook };
    }
    case "stop": {
      const { scope } = chosen.action;
      const audience = scope === "thread" || scope === "run" ? "thread" : "operator";
      return { audience, event: "budget.stopped", key, webhook };
    }
  }
}

/**
 * Decides what to do when something runs out. Pure: the same event, state and
 * configuration always give the same decision.
 *
 * Order of evaluation:
 * 1. a run that already produced a valid result is completed;
 * 2. the first applicable configured step wins;
 * 3. when no step applies, the answer is `stop`: never loop, never continue silently.
 */
export function decideExhaustion(
  event: ExhaustionEvent,
  state: ExhaustionState,
  config: ExhaustionConfig = {},
): ExhaustionDecision {
  let chosen: Chosen | null = null;
  if (state.resultValid) {
    chosen = { action: { kind: "complete" }, breaker: null };
  } else {
    for (const step of stepsFor(event, config)) {
      chosen = applyStep(step, event, state, config);
      if (chosen !== null) break;
    }
  }
  chosen ??= stop(event);
  return {
    ...chosen,
    notify: notifyFor(chosen, event, state, config),
    preserveWork: state.interrupted && !state.resultValid,
  };
}
