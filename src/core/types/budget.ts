import type { JsonObject } from "./json.js";

/**
 * Token and cost figures for one agent run. `estimated: true` means the
 * runner reported no numbers and the host estimated them from prompt and
 * transcript size; estimates are always marked, never passed off as actuals.
 */
export interface UsageAmount {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Input tokens served from a provider cache, when reported. */
  readonly cachedInputTokens?: number;
  /** Cost in US dollars, only when the runner reported one. */
  readonly costUsd?: number;
  readonly estimated: boolean;
}

/** One usage ledger entry: what a single agent run consumed. */
export interface UsageRecord extends UsageAmount {
  readonly runId: string;
  readonly threadKey: string;
  /** Repository slug, for the per-repository roll-up. */
  readonly repo: string;
  readonly role: string;
  readonly runner: string;
  readonly model: string | null;
  readonly durationMs: number;
  readonly at: Date;
}

/** What a budget is scoped to. */
export type BudgetScope = "run" | "thread" | "repo" | "runner" | "global";

/** The unit a budget counts. */
export type BudgetUnit = "tokens" | "cost_usd" | "agent_runs" | "rounds" | "wall_clock";

/** The period a budget covers. `rolling` covers the last `hours` hours. */
export type BudgetWindow =
  | { readonly kind: "per_run" }
  | { readonly kind: "per_pr" }
  | { readonly kind: "per_day" }
  | { readonly kind: "per_month" }
  | { readonly kind: "rolling"; readonly hours: number };

/** One configured limit. */
export interface BudgetLimit {
  readonly scope: BudgetScope;
  /** The scoped thing: a thread key, repository slug or runner id. Absent for `global` and `run`. */
  readonly scopeId?: string;
  readonly window: BudgetWindow;
  readonly unit: BudgetUnit;
  /** Hard limit. Reaching it is exhaustion. */
  readonly limit: number;
  /** Fraction of `limit` (0 to 1) at which one warning is issued. */
  readonly softRatio: number;
}

/** Spend against one limit at a point in time. */
export interface BudgetStatus {
  readonly limit: BudgetLimit;
  /** Settled spend plus outstanding reservations: accounting is conservative. */
  readonly used: number;
  readonly level: "ok" | "soft" | "exhausted";
  /** `used` plus what the run asking for room is expected to add. */
  readonly projected?: number;
  /** When the window rolls over, if it does. */
  readonly resetsAt: Date | null;
}

/** A hold on part of a budget, taken before a run starts and settled when it ends. */
export interface BudgetReservation {
  readonly id: string;
  /** The run the reservation is for. One reservation per run. */
  readonly runId: string;
  readonly estimate: UsageAmount;
  /** After this time an unsettled reservation is marked expired; its estimate then stands as estimated spend. */
  readonly expiresAt: Date;
}

/** Result of {@link BudgetLedger.reserve}. A refusal names the limit that would be exceeded, one already reached first. */
export type BudgetReserveResult =
  | { readonly ok: true; readonly reservation: BudgetReservation }
  | { readonly ok: false; readonly status: BudgetStatus };

/** What a reservation is checked against: every configured limit that covers these ids. */
export interface BudgetSubject {
  readonly runId: string;
  readonly threadKey: string;
  readonly repo: string;
  readonly runner: string;
}

/**
 * Atomic budget accounting. Checking a budget and then spending against it in
 * two steps lets two workers both pass the check; `reserve` does both in one
 * transaction, which is what makes "`used` includes outstanding reservations"
 * in {@link BudgetStatus} true.
 */
export interface BudgetLedger {
  /**
   * Reserves `estimate` against every limit covering `subject`, or refuses
   * without reserving anything when one of them would be exhausted.
   * Idempotent per `subject.runId`.
   */
  reserve(subject: BudgetSubject, estimate: UsageAmount): Promise<BudgetReserveResult>;
  /**
   * Replaces the reservation with the actual usage, also after the
   * reservation expired. Idempotent; the first settle wins. When `actual`
   * carries no cost, the cost the reservation held stays on record, marked
   * estimated: an unpriced run never settles at zero dollars.
   *
   * @returns true when the run's usage is on record (from this call or an
   * earlier settle); false when there was no reservation to settle, so the
   * actual usage was NOT recorded. A caller must treat false as a fault.
   */
  settle(reservationId: string, actual: UsageAmount): Promise<boolean>;
  /**
   * Drops a reservation for a run that never started, also after the
   * reservation expired: its held estimate stops counting. Idempotent; a
   * settled run is never dropped.
   */
  release(reservationId: string): Promise<void>;
  /** Current spend against every limit covering `subject`. */
  status(subject: Omit<BudgetSubject, "runId">): Promise<BudgetStatus[]>;
}

/**
 * Why agent work cannot continue as planned. Either one of Hail's own budgets
 * ran out, or a runner reported that the provider side did. `capacity` is not
 * here on purpose: it is transient and never treated as exhaustion.
 */
export type ExhaustionEvent =
  | { readonly kind: "budget"; readonly status: BudgetStatus }
  | {
      readonly kind: "provider";
      readonly runner: string;
      readonly reason: "usage-exhausted" | "auth" | "outdated";
      /** The provider's stated reset time, when the adapter could read one. */
      readonly resetAt?: Date;
    };

/** When a pause ends. `reset` uses the provider's reset time, or a re-probe interval when none is known. */
export type PauseUntil =
  | { readonly kind: "reset" }
  | { readonly kind: "duration"; readonly ms: number }
  | { readonly kind: "manual" };

/**
 * What the exhaustion policy decided. Exactly one action is chosen per event
 * by a pure function; `notify` may accompany any of them.
 */
export type ExhaustionAction =
  | { readonly kind: "failover"; readonly toRunner: string }
  | { readonly kind: "downgrade"; readonly model?: string; readonly effort?: string }
  | {
      readonly kind: "pause";
      readonly scope: BudgetScope;
      readonly scopeId?: string;
      readonly until: PauseUntil;
    }
  | {
      readonly kind: "stop";
      readonly scope: BudgetScope;
      readonly scopeId?: string;
      readonly reason: string;
    };

/**
 * An open breaker: agent work in its scope is paused. Stored in Postgres so
 * every host and every serverless invocation sees the same pauses.
 */
export interface BreakerRecord {
  readonly scope: BudgetScope;
  /**
   * Runner id, repository slug or thread key; empty string for `global`. A
   * paused repository that lost its name to another one, and was not seen
   * under a new name yet, is listed as `id:<repository id>`.
   */
  readonly scopeId: string;
  /** Stable lowercase reason code, such as `usage-exhausted`, `auth`, `budget` or `manual`. */
  readonly reason: string;
  readonly openedAt: Date;
  /** When the pause ends on its own; null means a human must resume. */
  readonly until: Date | null;
  /** When the next cheap resume probe is due, if probing applies. */
  readonly nextProbeAt: Date | null;
  readonly detail: JsonObject;
}

/**
 * A breaker to open. A pause of a repository always names a pull request of
 * it: the store finds the repository through the thread, also when it was
 * renamed meanwhile, and keeps its immutable id. A name alone would land on
 * whatever repository has it by then. `scopeId` is only what the caller calls
 * the repository; the store lists the pause under its name of today.
 */
export type NewBreaker = Omit<BreakerRecord, "openedAt" | "scope"> &
  (
    | { readonly scope: Exclude<BudgetScope, "repo"> }
    | { readonly scope: "repo"; readonly threadKey: string }
  );

/**
 * Read and write access to breakers. Assignment reads it to skip paused
 * runners; the budget module writes it. A breaker affects only agent work:
 * ingest and short jobs keep flowing while one is open.
 */
export interface BreakerStore {
  /**
   * Every breaker that is open at `now`. Expired breakers are not returned.
   *
   * With `subject`, those of other pull requests and repositories may be left
   * out, and those of this one are found by the immutable repository id where
   * it is known: under a new name too, and never those of another repository
   * that has the old name. They carry the names the subject gives. Whoever
   * decides whether work may run must pass it.
   */
  listOpen(
    now: Date,
    subject?: Pick<BudgetSubject, "threadKey" | "repo">,
  ): Promise<BreakerRecord[]>;
  /**
   * Opens (or replaces) the breaker for a scope.
   * @throws when a repository is to be paused through a thread nobody knows: nothing was paused then.
   */
  open(breaker: NewBreaker): Promise<void>;
  /** Closes a breaker. @returns false when none was open. */
  close(scope: BudgetScope, scopeId: string, actor: string): Promise<boolean>;
}

/**
 * Work captured from an interrupted run (uncommitted and unpushed changes as
 * a patch) so paid work is never lost. Tied to the thread and the head it was
 * made against; the next run is told it exists and may apply it.
 */
export interface PreservedWork {
  readonly id: string;
  readonly threadKey: string;
  readonly headSha: string;
  /** The run that produced it. */
  readonly runId: string;
  readonly bytes: number;
  readonly createdAt: Date;
}
