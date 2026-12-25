/**
 * Hail's own budgets: pure rules that turn measured usage into
 * `continue` or `stop`, plus the thin policy that reads the usage ledger.
 *
 * Invariant protected here: exceeding a budget is a stop with a reason, never
 * a silent overrun and never a silent continue. Everything except
 * `createBudgetPolicy` is a pure function of its arguments.
 */
import type {
  BudgetLimit,
  BudgetScope,
  BudgetStatus,
  BudgetUnit,
  BudgetWindow,
} from "../core/types.js";
import type { UsageFilter, UsageLedger, UsageTotals } from "../core/usage.js";
import { BUDGET_UNITS, usageInUnit } from "../core/usage.js";

/**
 * One configured budget: a limit with a name. `scopeId`, when set, restricts
 * the rule to one thread, repository or runner; when absent the rule applies
 * to every one of them separately. Calendar windows use UTC.
 */
export interface BudgetRule extends BudgetLimit {
  /** Stable name of the rule; part of notice keys, so renaming it re-arms notices. */
  readonly id: string;
}

/** Fraction of a limit at which the warning is raised when configuration does not say. */
export const DEFAULT_SOFT_RATIO = 0.8;

/** What is being run; selects which rules apply and which ledger rows count. */
export interface BudgetTarget {
  readonly runId?: string;
  readonly threadKey?: string;
  readonly repo?: string;
  readonly runner?: string;
  /**
   * Completed rounds of the thread, derived from verdict records (a failed or
   * hung run is not a round). When absent, the ledger's upper bound is used,
   * so a missing value can only make the check stricter.
   */
  readonly rounds?: number;
}

/** What the next run is expected to add, per unit. */
export interface RunEstimate {
  readonly tokens: number;
  readonly costUsd?: number;
  readonly wallClockSeconds?: number;
  /** Agent runs the estimate stands for. Defaults to 1. */
  readonly agentRuns?: number;
  /** True when the run starts a round the thread has not been charged for yet. */
  readonly startsRound?: boolean;
}

/** An estimate that adds nothing: used to evaluate budgets after a run has settled. */
export const NO_ESTIMATE: RunEstimate = Object.freeze({ tokens: 0, agentRuns: 0 });

/** The start, end and name of the window a rule is counting in at `now`. */
export interface WindowBounds {
  /** Rows from this instant on count; `null` means no time bound (per run, per pull request). */
  readonly start: Date | null;
  /** When the window resets on its own; `null` when it never does or cannot be known in advance. */
  readonly end: Date | null;
  /** Stable name of this window instance, for example `2026-12-24`; part of notice keys. */
  readonly id: string;
}

const HOUR_MS = 3_600_000;

/**
 * Computes the window a rule counts in. Calendar windows are UTC so that every
 * host and every serverless invocation agrees on where a day starts.
 */
export function windowBounds(window: BudgetWindow, now: Date): WindowBounds {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  switch (window.kind) {
    case "per_run":
      return { start: null, end: null, id: "run" };
    case "per_pr":
      return { start: null, end: null, id: "pr" };
    case "per_day": {
      const start = new Date(Date.UTC(y, m, now.getUTCDate()));
      const end = new Date(start.getTime() + 24 * HOUR_MS);
      return { start, end, id: start.toISOString().slice(0, 10) };
    }
    case "per_month": {
      const start = new Date(Date.UTC(y, m, 1));
      return { start, end: new Date(Date.UTC(y, m + 1, 1)), id: start.toISOString().slice(0, 7) };
    }
    case "rolling": {
      const span = window.hours * HOUR_MS;
      const bucket = Math.floor(now.getTime() / span);
      // A rolling window frees up gradually; there is no single reset instant.
      return {
        start: new Date(now.getTime() - span),
        end: null,
        id: `rolling-${String(window.hours)}h-${String(bucket)}`,
      };
    }
  }
}

/**
 * Lists what is wrong with a rule; an empty list means it is usable. A config
 * with an invalid budget must be refused at start-up, not discovered when the
 * budget fails to stop anything.
 */
export function validateBudgetRule(rule: BudgetRule): string[] {
  const problems: string[] = [];
  if (rule.id.trim() === "" || /[\s:]/u.test(rule.id)) {
    problems.push("id must be non-empty and contain no whitespace or ':'");
  }
  if (!BUDGET_UNITS.includes(rule.unit)) problems.push(`unknown unit ${String(rule.unit)}`);
  if (!Number.isFinite(rule.limit) || rule.limit <= 0) problems.push("limit must be > 0");
  if (!(rule.softRatio > 0 && rule.softRatio <= 1)) problems.push("softRatio must be in (0, 1]");
  if (rule.scopeId !== undefined && (rule.scope === "global" || rule.scope === "run")) {
    problems.push("scopeId is meaningless for scope 'global' or 'run'");
  }
  const window = rule.window.kind;
  if ((rule.scope === "run") !== (window === "per_run")) {
    problems.push("scope 'run' and window 'per_run' go together");
  }
  if (window === "per_pr" && rule.scope !== "thread") {
    problems.push("window 'per_pr' needs scope 'thread'");
  }
  if (rule.window.kind === "rolling" && !(rule.window.hours > 0)) {
    problems.push("rolling window needs hours > 0");
  }
  if (rule.unit === "rounds" && rule.scope !== "thread") {
    problems.push("unit 'rounds' needs scope 'thread'");
  }
  if (rule.unit === "agent_runs" && rule.scope === "run") {
    problems.push("unit 'agent_runs' is meaningless for scope 'run'");
  }
  return problems;
}

/**
 * The id of the thing a scope limits for this subject: a thread key, a
 * repository slug, a runner id or a run id; the empty string for `global`.
 * Returns `null` when the subject lacks what the scope needs. Breakers use
 * the same ids.
 */
export function subjectScopeId(scope: BudgetScope, subject: BudgetTarget): string | null {
  switch (scope) {
    case "global":
      return "";
    case "run":
      return subject.runId ?? null;
    case "thread":
      return subject.threadKey ?? null;
    case "repo":
      return subject.repo ?? null;
    case "runner":
      return subject.runner ?? null;
  }
}

/** A printable key for a scope and id, for example `thread:octo-org/widgets#7` or `global`. */
export function scopeKey(scope: BudgetScope, scopeId: string | undefined): string {
  return scope === "global" ? "global" : `${scope}:${scopeId ?? ""}`;
}

/**
 * The id a rule limits for this subject, or `null` when the rule does not
 * apply: the subject lacks the scope's id, or the rule names a different one.
 */
export function appliesTo(rule: BudgetRule, subject: BudgetTarget): string | null {
  const id = subjectScopeId(rule.scope, subject);
  if (id === null) return null;
  return rule.scopeId !== undefined && rule.scopeId !== id ? null : id;
}

/** The ledger rows a rule counts for a subject at `now`, or `null` when the rule does not apply. */
export function usageFilterFor(
  rule: BudgetRule,
  subject: BudgetTarget,
  now: Date,
): UsageFilter | null {
  const id = appliesTo(rule, subject);
  if (id === null) return null;
  const { start } = windowBounds(rule.window, now);
  const since = start === null ? {} : { since: start };
  switch (rule.scope) {
    case "global":
      return since;
    case "run":
      return { ...since, runId: id };
    case "thread":
      return { ...since, threadKey: id };
    case "repo":
      return { ...since, repo: id };
    case "runner":
      return { ...since, runner: id };
  }
}

/** How close a rule is to its limit. */
export type BudgetLevel = BudgetStatus["level"];

/**
 * One rule evaluated against measured usage: a `BudgetStatus` whose `limit`
 * is the rule resolved for the subject (its `scopeId` filled in), plus what
 * notices and reports need.
 */
export interface BudgetLine extends BudgetStatus {
  readonly limit: BudgetRule;
  /** Name of the window instance, for example `2026-12-24`. */
  readonly windowId: string;
  /** `used` plus what the next run is expected to add. */
  readonly projected: number;
  /** True when `used` includes estimated numbers. */
  readonly estimated: boolean;
  /**
   * Idempotency key for the one notice this line may cause: one per rule,
   * scope, window instance and level.
   */
  readonly noticeKey: string;
}

/** What a run is expected to add to a rule's unit. */
export function estimateInUnit(estimate: RunEstimate, unit: BudgetUnit): number {
  switch (unit) {
    case "tokens":
      return Math.max(0, estimate.tokens);
    case "cost_usd":
      return Math.max(0, estimate.costUsd ?? 0);
    case "agent_runs":
      return Math.max(0, estimate.agentRuns ?? 1);
    case "rounds":
      return estimate.startsRound === true ? 1 : 0;
    case "wall_clock":
      return Math.max(0, estimate.wallClockSeconds ?? 0);
  }
}

/**
 * Classifies one rule. `exhausted` means the limit is already reached or the
 * next run would cross it; `soft` means the projection is at or past the
 * warning threshold. A reservation counts as spend, so the check is conservative.
 */
export function budgetLevel(rule: BudgetRule, used: number, add: number): BudgetLevel {
  const projected = used + add;
  if (used >= rule.limit || projected > rule.limit) return "exhausted";
  if (projected >= rule.limit * rule.softRatio) return "soft";
  return "ok";
}

/** Evaluates one rule for a subject. Returns `null` when the rule does not apply to it. */
export function evaluateRule(
  rule: BudgetRule,
  subject: BudgetTarget,
  usage: UsageTotals,
  estimate: RunEstimate,
  now: Date,
): BudgetLine | null {
  const id = appliesTo(rule, subject);
  if (id === null) return null;
  const used =
    rule.unit === "rounds" && subject.rounds !== undefined
      ? subject.rounds
      : usageInUnit(usage, rule.unit);
  const add = estimateInUnit(estimate, rule.unit);
  const level = budgetLevel(rule, used, add);
  const window = windowBounds(rule.window, now);
  return {
    limit: { ...rule, scopeId: id },
    used,
    level,
    resetsAt: window.end,
    windowId: window.id,
    projected: used + add,
    estimated: usage.estimated,
    noticeKey: `budget:${rule.id}:${scopeKey(rule.scope, id)}:${window.id}:${level}`,
  };
}

/**
 * The outcome of checking every applicable budget. `stop` lists every exhausted
 * rule (narrowest scope first); `warnings` lists rules past their
 * soft threshold. Both carry notice keys so each is reported exactly once.
 */
export type BudgetDecision =
  | {
      readonly kind: "continue";
      readonly warnings: readonly BudgetLine[];
      /** Rules below their soft threshold, for status reports. */
      readonly clear: readonly BudgetLine[];
    }
  | {
      readonly kind: "stop";
      readonly exhausted: readonly BudgetLine[];
      readonly warnings: readonly BudgetLine[];
      readonly clear: readonly BudgetLine[];
    };

const SCOPE_ORDER: readonly BudgetScope[] = ["run", "thread", "runner", "repo", "global"];

/** Combines evaluated rules into one decision. Any exhausted line stops; nothing is averaged away. */
export function decideBudget(lines: readonly BudgetLine[]): BudgetDecision {
  const byScope = (a: BudgetLine, b: BudgetLine): number =>
    SCOPE_ORDER.indexOf(a.limit.scope) - SCOPE_ORDER.indexOf(b.limit.scope);
  const exhausted = lines.filter((line) => line.level === "exhausted").sort(byScope);
  const warnings = lines.filter((line) => line.level === "soft").sort(byScope);
  const clear = lines.filter((line) => line.level === "ok").sort(byScope);
  return exhausted.length > 0
    ? { kind: "stop", exhausted, warnings, clear }
    : { kind: "continue", warnings, clear };
}

/** Limits a runner must enforce while a run is in progress (from `run`-scoped rules). */
export interface RunLimits {
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  readonly maxWallClockSeconds?: number;
}

/**
 * Extracts the in-flight limits of a run. The ledger only sees a run's numbers
 * when it settles, so a per-run cap has to be handed to the runner; the
 * tightest rule per unit wins.
 */
export function runLimits(rules: readonly BudgetRule[]): RunLimits {
  const tightest = (unit: BudgetUnit): number | undefined => {
    const limits = rules.filter((r) => r.scope === "run" && r.unit === unit).map((r) => r.limit);
    return limits.length === 0 ? undefined : Math.min(...limits);
  };
  const tokens = tightest("tokens");
  const cost = tightest("cost_usd");
  const wall = tightest("wall_clock");
  return {
    ...(tokens === undefined ? {} : { maxTokens: tokens }),
    ...(cost === undefined ? {} : { maxCostUsd: cost }),
    ...(wall === undefined ? {} : { maxWallClockSeconds: wall }),
  };
}

/** The three short-hand budget settings. */
export interface BudgetShorthand {
  readonly perPrTokens?: number;
  readonly perDayTokens?: number;
  readonly maxRounds?: number;
}

/** Expands the short-hand settings into ordinary rules, so there is one code path for limits. */
export function rulesFromShorthand(
  shorthand: BudgetShorthand,
  softRatio: number = DEFAULT_SOFT_RATIO,
): BudgetRule[] {
  const rules: BudgetRule[] = [];
  const add = (
    id: string,
    scope: BudgetScope,
    window: BudgetWindow,
    unit: BudgetUnit,
    limit: number,
  ) => rules.push({ id, scope, window, unit, limit, softRatio });
  const { perPrTokens, perDayTokens, maxRounds } = shorthand;
  if (perPrTokens !== undefined)
    add("per-pr-tokens", "thread", { kind: "per_pr" }, "tokens", perPrTokens);
  if (perDayTokens !== undefined)
    add("per-day-tokens", "global", { kind: "per_day" }, "tokens", perDayTokens);
  if (maxRounds !== undefined) add("max-rounds", "thread", { kind: "per_pr" }, "rounds", maxRounds);
  return rules;
}

/**
 * The budget check handlers call before reserving and starting an agent run
 * (with the run's estimate) and after it settles (with `NO_ESTIMATE`). Check
 * first, then reserve: a run's own reservation must not be counted twice.
 */
export interface BudgetPolicy {
  check(subject: BudgetTarget, estimate: RunEstimate, now: Date): Promise<BudgetDecision>;
}

/**
 * Builds the budget policy over a usage ledger. Rules are validated here: an
 * invalid rule throws at construction, so a broken budget can never be
 * mistaken for "no budget".
 */
export function createBudgetPolicy(
  rules: readonly BudgetRule[],
  ledger: Pick<UsageLedger, "totals">,
): BudgetPolicy {
  const seen = new Set<string>();
  for (const rule of rules) {
    const problems = validateBudgetRule(rule);
    if (seen.has(rule.id)) problems.push("duplicate id");
    seen.add(rule.id);
    if (problems.length > 0) {
      throw new TypeError(`invalid budget rule ${JSON.stringify(rule.id)}: ${problems.join("; ")}`);
    }
  }
  return {
    async check(subject, estimate, now) {
      const lines: BudgetLine[] = [];
      for (const rule of rules) {
        const filter = usageFilterFor(rule, subject, now);
        if (filter === null) continue;
        const usage = await ledger.totals(filter);
        const line = evaluateRule(rule, subject, usage, estimate, now);
        if (line !== null) lines.push(line);
      }
      return decideBudget(lines);
    },
  };
}
