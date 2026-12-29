/**
 * Usage accounting contracts and the pure arithmetic behind them.
 *
 * Every agent run is measured: a reservation is written BEFORE the run starts
 * and settled with actual numbers after it ends, so a run that crashes still
 * counts against its budgets. This file holds the types, the store interface
 * and the pure helpers; the Postgres implementation lives beside it.
 */

import type { BudgetUnit, UsageAmount, UsageRecord } from "./types.js";

/** Every unit, in a stable order (used for validation and reports). */
export const BUDGET_UNITS: readonly BudgetUnit[] = [
  "tokens",
  "cost_usd",
  "agent_runs",
  "rounds",
  "wall_clock",
];

/** How a ledger row came to hold its numbers. */
export type UsageState = "reserved" | "settled" | "expired";

/**
 * A reservation written before an agent run starts. The estimate counts as
 * spend until the run settles, so concurrent runs cannot both squeeze under a
 * limit that only one of them fits.
 */
export interface UsageReservation {
  /** Unique id of the agent run; the idempotency key of the ledger row. */
  readonly runId: string;
  /** The thread the run works on. */
  readonly threadKey: string;
  /** Repository slug (with its forge suffix when not the default forge). */
  readonly repo: string;
  /** Role being run, for example `review` or `fix`. */
  readonly role: string;
  /** Configured runner id. */
  readonly runner: string;
  /** Model id from configuration, when the runner has one. */
  readonly model: string | null;
  /** Review/fix round of the thread this run belongs to, when it has one. */
  readonly round: number | null;
  /** Head commit the run was planned on, so spend can be counted per (thread, head, step). */
  readonly headSha: string | null;
  /** Estimated total tokens (input plus output) the run will use. */
  readonly estimatedTokens: number;
  /**
   * Estimated cost of the run in US dollars, when the caller can price it.
   * Held like the tokens, so that concurrent runs cannot together overrun a
   * cost limit that each of them fits under alone.
   */
  readonly estimatedCostUsd?: number;
  /** When the run starts. */
  readonly at: Date;
  /**
   * After this time an unsettled reservation is marked `expired`. The run
   * may well have spent what it reserved, so the estimate stays counted as
   * estimated spend; a late settle still replaces it with the real figures.
   */
  readonly expiresAt: Date;
}

/** Numbers a runner reported for a finished run. Absent fields were not reported. */
export interface ReportedUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly costUsd?: number;
}

/** What is written to the ledger when a run ends. */
export interface UsageSettlement {
  /** Reported figures, or an estimate marked `estimated: true`. */
  readonly usage: UsageAmount;
  readonly durationMs: number;
  /** Model the run actually used, when known; `null` keeps the reserved one. */
  readonly model: string | null;
  /**
   * The cost to record when the runner reported none AND the reservation
   * held none: the configured ceiling for an unpriced run. Without it such a
   * row has no cost at all.
   */
  readonly unpricedCostUsd?: number;
}

/** One ledger row as stored: the usage record plus its accounting state. */
export interface LedgerEntry extends UsageRecord {
  readonly state: UsageState;
  readonly round: number | null;
  readonly headSha: string | null;
  readonly expiresAt: Date;
  readonly settledAt: Date | null;
}

/** Selects ledger rows to add up. Every given field must match; omitted fields match all. */
export interface UsageFilter {
  readonly runId?: string;
  readonly threadKey?: string;
  readonly repo?: string;
  readonly runner?: string;
  /** Only runs planned on this head commit. */
  readonly headSha?: string;
  /** Only runs of this role (the step). */
  readonly role?: string;
  /** Only rows whose run started at or after this instant. */
  readonly since?: Date;
}

/** Spend added up over a set of ledger rows. */
export interface UsageTotals {
  /** Input plus output tokens; reservations contribute their estimate. */
  readonly tokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /**
   * Sum of cost: what runners reported, plus the held estimate of every row
   * whose run reported none (unsettled, expired, or settled by an unpriced
   * runner). A held estimate marks the total `estimated`.
   */
  readonly costUsd: number;
  /** Number of agent runs (reserved, settled and expired). */
  readonly agentRuns: number;
  /**
   * Number of distinct rounds among the rows. An upper bound: a run that
   * failed or hung still recorded its round. The authority for rounds is the
   * verdict history, which callers pass to the budget check when they have it.
   */
  readonly rounds: number;
  /** Total run time in seconds. */
  readonly wallClockSeconds: number;
  /** True when any contributing row holds estimated rather than reported numbers. */
  readonly estimated: boolean;
}

/** One line of a per-day or per-thread report. */
export interface UsageRollup extends UsageTotals {
  /** `YYYY-MM-DD` (UTC) for a daily roll-up, the thread key for a per-thread one. */
  readonly key: string;
}

/**
 * The usage ledger. All state is in the database so that budgets hold across
 * hosts and serverless invocations.
 *
 * Invariants every implementation keeps:
 * - `reserve` is idempotent per `runId`: a duplicated job cannot double-count.
 * - `settle` replaces the estimate of a row that is `reserved` or `expired`
 *   (a run that outlived its reservation still reports real spend); settling
 *   twice, or settling a released run, changes nothing and returns `false`.
 * - A run that reports no cost never settles at zero dollars: the row keeps
 *   the cost it held (see {@link settledCost}) and stays `estimated`, so a
 *   runner without prices cannot slip under a cost limit.
 * - `totals` of a pull request that Hail built holds the runs that planned and
 *   built it as well, though not as rounds. Every other report shows them under
 *   the issue, so nothing is counted twice in a sum over all threads.
 * - A reservation counts as spend in `totals` (tokens and cost) until it is
 *   settled, and keeps counting after it expires: spend is never refunded on
 *   a guess.
 */
export interface UsageLedger {
  /**
   * The key and repository name a thread has today, for a caller that may
   * still use those from before a rename. Unknown keys are returned as given.
   */
  currentNames(
    threadKey: string,
    repo: string,
  ): Promise<{ readonly threadKey: string; readonly repo: string }>;
  /** Records the estimate before the run starts. Returns `false` if the run was already recorded. */
  reserve(reservation: UsageReservation): Promise<boolean>;
  /**
   * Replaces the estimate with actual numbers. Returns `false` if there was
   * nothing to settle (already settled, released or never reserved); the
   * caller must not ignore that: the figures were not recorded.
   */
  settle(runId: string, settlement: UsageSettlement, settledAt: Date): Promise<boolean>;
  /**
   * Drops the reservation of a run that never started, whether it is still
   * `reserved` or was marked `expired` in the meantime: an expired row is
   * kept only because nobody knows what its run spent, and the caller of
   * `release` knows it spent nothing. Returns `false` when there was no
   * unsettled reservation; a settled run is never dropped.
   */
  release(runId: string): Promise<boolean>;
  /**
   * Marks unsettled reservations whose `expiresAt` has passed as `expired`.
   * The estimate is kept as estimated spend, not given back: nobody knows
   * what a run that never settled consumed, so the conservative figure stands.
   * Returns the number of rows changed. Safe to run late, twice or concurrently.
   */
  expireReservations(now: Date): Promise<number>;
  /** The ledger row of a run, or `null`. */
  get(runId: string): Promise<LedgerEntry | null>;
  /** Adds up the rows matching the filter. */
  totals(filter: UsageFilter): Promise<UsageTotals>;
  /** Per-day (UTC) totals for rows matching the filter, oldest day first. */
  byDay(filter: UsageFilter): Promise<UsageRollup[]>;
  /** Per-thread totals for rows matching the filter, largest spend first. */
  byThread(filter: UsageFilter): Promise<UsageRollup[]>;
}

/** Totals of an empty set of rows. */
export const ZERO_USAGE: UsageTotals = Object.freeze({
  tokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  agentRuns: 0,
  rounds: 0,
  wallClockSeconds: 0,
  estimated: false,
});

/** Characters per token used for estimates. Deliberately low so estimates err high. */
export const CHARS_PER_TOKEN_ESTIMATE = 3;

/**
 * Estimates the token count of a text of `chars` characters. The estimate errs
 * high on purpose: an under-estimate would let a run slip past a budget.
 */
export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE);
}

/** Text sizes used to estimate usage when a runner reports none. */
export interface UsageFallback {
  /** Characters of prompt and context the host sent. */
  readonly promptChars: number;
  /** Characters of transcript or answer the agent produced. */
  readonly outputChars: number;
}

function isCount(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

/**
 * Turns what a runner reported into ledger figures. Reported token counts are
 * used as they are; when either count is missing, both are estimated from text
 * sizes and the amount is marked `estimated`. Cost is never invented: no
 * reported cost means no cost field.
 */
export function usageAmount(reported: ReportedUsage | null, fallback: UsageFallback): UsageAmount {
  const cost = reported !== null && isCount(reported.costUsd) ? { costUsd: reported.costUsd } : {};
  if (reported !== null && isCount(reported.inputTokens) && isCount(reported.outputTokens)) {
    return {
      inputTokens: Math.round(reported.inputTokens),
      outputTokens: Math.round(reported.outputTokens),
      ...(isCount(reported.cachedInputTokens)
        ? { cachedInputTokens: Math.round(reported.cachedInputTokens) }
        : {}),
      ...cost,
      estimated: false,
    };
  }
  return {
    inputTokens: estimateTokensFromChars(fallback.promptChars),
    outputTokens: estimateTokensFromChars(fallback.outputChars),
    ...cost,
    estimated: true,
  };
}

/** The amount of one unit in a totals row, in the unit a budget limit is written in. */
export function usageInUnit(totals: UsageTotals, unit: BudgetUnit): number {
  switch (unit) {
    case "tokens":
      return totals.tokens;
    case "cost_usd":
      return totals.costUsd;
    case "agent_runs":
      return totals.agentRuns;
    case "rounds":
      return totals.rounds;
    case "wall_clock":
      return totals.wallClockSeconds;
  }
}

/**
 * Adds up ledger rows. This is the reference arithmetic: the SQL roll-ups and
 * the in-memory fake must agree with it.
 */
export function sumUsage(entries: readonly LedgerEntry[]): UsageTotals {
  const rounds = new Set<string>();
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let durationMs = 0;
  let estimated = false;
  for (const entry of entries) {
    inputTokens += entry.inputTokens;
    outputTokens += entry.outputTokens;
    costUsd += entry.costUsd ?? 0;
    durationMs += entry.durationMs;
    estimated ||= entry.estimated;
    // What a round of an issue is called is an attempt; only a pull request has rounds.
    if (entry.round !== null && !entry.threadKey.startsWith("issue:"))
      rounds.add(`${entry.threadKey}\u0000${String(entry.round)}`);
  }
  return {
    tokens: inputTokens + outputTokens,
    inputTokens,
    outputTokens,
    costUsd,
    agentRuns: entries.length,
    rounds: rounds.size,
    wallClockSeconds: Math.round(durationMs / 1000),
    estimated,
  };
}

/** True when a ledger row matches a filter. Shared by the fake and by tests of the SQL. */
export function matchesUsageFilter(entry: LedgerEntry, filter: UsageFilter): boolean {
  if (filter.runId !== undefined && entry.runId !== filter.runId) return false;
  if (filter.threadKey !== undefined && entry.threadKey !== filter.threadKey) return false;
  if (filter.repo !== undefined && entry.repo !== filter.repo) return false;
  if (filter.runner !== undefined && entry.runner !== filter.runner) return false;
  if (filter.headSha !== undefined && entry.headSha !== filter.headSha) return false;
  if (filter.role !== undefined && entry.role !== filter.role) return false;
  if (filter.since !== undefined && entry.at.getTime() < filter.since.getTime()) return false;
  return true;
}

/**
 * The cost a reservation holds: the estimate when it is a usable amount, else
 * `null` (no cost held). A negative or non-finite estimate holds nothing
 * rather than lowering the sum.
 */
export function reservedCost(estimatedCostUsd: number | undefined): number | null {
  if (estimatedCostUsd === undefined || !Number.isFinite(estimatedCostUsd)) return null;
  return estimatedCostUsd > 0 ? estimatedCostUsd : null;
}

/**
 * The ledger row a reservation becomes. A reservation holds its whole estimate
 * as input tokens, holds its estimated cost when it has one, and is marked
 * `estimated` until it settles.
 */
export function reservationEntry(reservation: UsageReservation): LedgerEntry {
  const { estimatedTokens, estimatedCostUsd, ...rest } = reservation;
  const cost = reservedCost(estimatedCostUsd);
  return {
    ...rest,
    state: "reserved",
    inputTokens: Math.max(0, Math.round(estimatedTokens)),
    outputTokens: 0,
    ...(cost === null ? {} : { costUsd: cost }),
    durationMs: 0,
    estimated: true,
    settledAt: null,
  };
}

/**
 * The cost a row holds once its run settled: the reported cost when there is
 * one; otherwise what the reservation held; otherwise the unpriced ceiling;
 * otherwise nothing. Protects cost limits from a runner that reports no
 * cost: silence is not zero dollars. A cost that was not reported is a held
 * estimate and the row says so (`estimated`), so no cost is passed off as
 * reported.
 */
export function settledCost(
  reportedCostUsd: number | undefined,
  heldCostUsd: number | undefined,
  unpricedCostUsd: number | undefined,
): { readonly costUsd: number | null; readonly estimated: boolean } {
  if (reportedCostUsd !== undefined) return { costUsd: reportedCostUsd, estimated: false };
  const held = heldCostUsd ?? reservedCost(unpricedCostUsd);
  return { costUsd: held, estimated: held !== null };
}

/** The ledger row after a run settles. Shared by the fake so it cannot drift from the SQL. */
export function settledEntry(
  entry: LedgerEntry,
  settlement: UsageSettlement,
  settledAt: Date,
): LedgerEntry {
  const { runId, threadKey, repo, role, runner, round, headSha, at, expiresAt } = entry;
  const { costUsd: reported, ...usage } = settlement.usage;
  const cost = settledCost(reported, entry.costUsd, settlement.unpricedCostUsd);
  return {
    runId,
    threadKey,
    repo,
    role,
    runner,
    round,
    headSha,
    at,
    expiresAt,
    ...usage,
    ...(cost.costUsd === null ? {} : { costUsd: cost.costUsd }),
    estimated: usage.estimated || cost.estimated,
    model: settlement.model ?? entry.model,
    durationMs: Math.max(0, Math.round(settlement.durationMs)),
    state: "settled",
    settledAt,
  };
}

/**
 * The ledger row after its reservation expired. The estimate (tokens and
 * cost) stays as estimated spend: refunding it would let a run that crashed
 * after spending real money vanish from its budgets.
 */
export function expiredEntry(entry: LedgerEntry, now: Date): LedgerEntry {
  return { ...entry, state: "expired", estimated: true, settledAt: now };
}
