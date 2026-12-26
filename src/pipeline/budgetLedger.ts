/**
 * `BudgetLedger`: atomic budget accounting over the usage ledger.
 *
 * Invariant protected here: checking a budget and spending against it are one
 * step. `reserve` evaluates every rule and writes the reservation inside one
 * exclusive block, so two workers that start at the same moment cannot both
 * pass a limit that has room for only one of them. A reservation holds the
 * estimated cost as well as the tokens, so the same is true of a cost limit.
 * Spend is never dropped silently: a reservation that expires keeps counting
 * as estimated spend, a late settle still lands, and a settle that finds no
 * reservation is reported. A run nobody can price holds the unpriced ceiling
 * and, when its runner reports no cost, settles at what it held (marked
 * estimated), so it cannot evade a cost limit. A reservation released after
 * it expired stops counting. The decision itself is the pure budget policy;
 * this file only supplies it with consistent numbers.
 */
import type {
  BudgetLedger,
  BudgetReservation,
  BudgetReserveResult,
  BudgetStatus,
  BudgetSubject,
  Logger,
  UsageAmount,
} from "../core/types.js";
import type { LedgerEntry, UsageLedger } from "../core/usage.js";
import { reservedCost } from "../core/usage.js";
import type { ExclusiveLedger } from "../core/usageStore.js";
import type { BudgetRule, RunEstimate } from "./budget.js";
import { createBudgetPolicy, NO_ESTIMATE } from "./budget.js";

/** How long an unsettled reservation holds budget unless configured otherwise: six hours. */
export const DEFAULT_RESERVATION_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * What a reservation is made for. Beyond the ids every limit is matched
 * against, the optional fields are recorded on the ledger row so spend can be
 * reported per role, model, round and head commit.
 */
export interface RunSubject extends BudgetSubject {
  readonly role?: string;
  readonly model?: string | null;
  readonly headSha?: string | null;
  /** The thread round this run belongs to. */
  readonly round?: number | null;
  /** True when the run starts a round the thread has not been charged for yet. */
  readonly startsRound?: boolean;
  /** Completed rounds from verdict records; overrides the ledger's upper bound. */
  readonly rounds?: number;
}

/** Extra facts recorded when a run settles. */
export interface SettleDetails {
  readonly durationMs?: number;
  readonly model?: string | null;
}

/** The budget ledger plus the operations the host's tick and reports need. */
export interface HailBudgetLedger extends BudgetLedger {
  reserve(subject: RunSubject, estimate: UsageAmount): Promise<BudgetReserveResult>;
  settle(reservationId: string, actual: UsageAmount, details?: SettleDetails): Promise<boolean>;
  /**
   * Marks reservations whose expiry has passed as expired. Their estimate
   * stays counted as estimated spend. For the periodic tick.
   */
  expire(): Promise<number>;
}

/** What `createBudgetLedger` needs. */
export interface BudgetLedgerOptions {
  /** The configured budgets. Validated at construction. */
  readonly rules: readonly BudgetRule[];
  /** The ledger, for single-statement operations. A reservation goes through `exclusive` only. */
  readonly ledger: Omit<UsageLedger, "reserve">;
  /** Exclusive access to the same ledger, for check-and-reserve. */
  readonly exclusive: ExclusiveLedger;
  readonly now: () => Date;
  readonly reservationTtlMs?: number;
  /**
   * The cost, in US dollars, held for a run whose estimate carries no price
   * (configuration `budgets.unpriced_reservation_usd`). Such a run is checked
   * against cost limits with this amount and, when its runner reports no
   * cost either, settles at it. `null` holds nothing for unpriced runs and is
   * only safe where no cost limit is configured; it must be chosen, so it
   * cannot be forgotten.
   */
  readonly unpricedCostUsd: number | null;
  /** Receives `budget.settle.failed` when actual usage could not be recorded. */
  readonly log?: Logger;
}

/** What a run is checked with against the rules. A run without a price counts as the unpriced ceiling. */
export function estimateOf(
  amount: UsageAmount,
  subject: Pick<RunSubject, "startsRound">,
  unpricedCostUsd: number | null,
): RunEstimate {
  // No usable price on the estimate: hold the unpriced ceiling instead of nothing.
  const cost = reservedCost(amount.costUsd) ?? reservedCost(unpricedCostUsd ?? undefined);
  return {
    tokens: amount.inputTokens + amount.outputTokens,
    ...(cost === null ? {} : { costUsd: cost }),
    ...(subject.startsRound === undefined ? {} : { startsRound: subject.startsRound }),
  };
}

function reservationOf(entry: LedgerEntry): BudgetReservation {
  return {
    id: entry.runId,
    runId: entry.runId,
    estimate: {
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      ...(entry.costUsd === undefined ? {} : { costUsd: entry.costUsd }),
      estimated: true,
    },
    expiresAt: entry.expiresAt,
  };
}

/**
 * Builds the budget ledger. The reservation id is the run id, so a job that
 * is delivered twice reserves once and settles once.
 *
 * @throws {TypeError} when a rule is invalid: a broken budget must never be
 * mistaken for "no budget".
 */
export function createBudgetLedger(options: BudgetLedgerOptions): HailBudgetLedger {
  const { rules, ledger, exclusive, now, unpricedCostUsd } = options;
  const ttl = options.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;
  createBudgetPolicy(rules, ledger); // validates the rules once, up front

  return {
    reserve(subject: RunSubject, estimate: UsageAmount): Promise<BudgetReserveResult> {
      return exclusive(subject.threadKey, async (locked): Promise<BudgetReserveResult> => {
        const at = now();
        const existing = await locked.get(subject.runId);
        if (existing !== null) return { ok: true, reservation: reservationOf(existing) };
        // Label reservations past their expiry. They keep counting: a run
        // that never settled may have spent everything it reserved.
        await locked.expireReservations(at);
        const { runId, runner, rounds } = subject;
        // A job that runs during a rename still has the old names. Read under
        // the lock a rename takes too, so the check and the row both use the
        // names the earlier spend was moved to.
        const { threadKey, repo } = await locked.currentNames(subject.threadKey, subject.repo);
        const target = {
          runId,
          threadKey,
          repo,
          runner,
          ...(rounds === undefined ? {} : { rounds }),
        };
        const run = estimateOf(estimate, subject, unpricedCostUsd);
        const cost = reservedCost(run.costUsd);
        const decision = await createBudgetPolicy(rules, locked).check(target, run, at);
        // A limit that is reached stands for every run, so it is named before one that only
        // this run is too large for.
        const exhausted = decision.kind === "stop" ? decision.exhausted : [];
        const refused = exhausted.find(({ used, limit }) => used >= limit.limit) ?? exhausted[0];
        if (refused !== undefined) return { ok: false, status: refused };
        const expiresAt = new Date(at.getTime() + ttl);
        await locked.reserve({
          runId,
          threadKey,
          repo,
          runner,
          role: subject.role ?? "unknown",
          model: subject.model ?? null,
          round: subject.round ?? null,
          headSha: subject.headSha ?? null,
          estimatedTokens: run.tokens,
          ...(cost === null ? {} : { estimatedCostUsd: cost }),
          at,
          expiresAt,
        });
        const held = {
          inputTokens: run.tokens,
          outputTokens: 0,
          ...(cost === null ? {} : { costUsd: cost }),
          estimated: true,
        };
        return { ok: true, reservation: { id: runId, runId, estimate: held, expiresAt } };
      });
    },

    async settle(
      reservationId: string,
      actual: UsageAmount,
      details?: SettleDetails,
    ): Promise<boolean> {
      const settlement = {
        usage: actual,
        durationMs: details?.durationMs ?? 0,
        model: details?.model ?? null,
        ...(unpricedCostUsd === null ? {} : { unpricedCostUsd }),
      };
      if (await ledger.settle(reservationId, settlement, now())) return true;
      // Nothing was written. A repeat of an earlier settle is harmless; no
      // row at all means real spend went unrecorded, which must be visible.
      const row = await ledger.get(reservationId);
      if (row?.state === "settled") return true;
      options.log?.event("budget.settle.failed", {
        run_id: reservationId,
        reason: row === null ? "no-reservation" : `state-${row.state}`,
        input_count: actual.inputTokens,
        output_count: actual.outputTokens,
        cost_usd: actual.costUsd,
        estimated: actual.estimated,
      });
      return false;
    },

    async release(reservationId: string): Promise<void> {
      await ledger.release(reservationId);
    },

    async status(subject: Omit<BudgetSubject, "runId">): Promise<BudgetStatus[]> {
      const names = await ledger.currentNames(subject.threadKey, subject.repo);
      const current = { ...subject, threadKey: names.threadKey, repo: names.repo };
      const decision = await createBudgetPolicy(rules, ledger).check(current, NO_ESTIMATE, now());
      const exhausted = decision.kind === "stop" ? decision.exhausted : [];
      return [...exhausted, ...decision.warnings, ...decision.clear];
    },

    expire(): Promise<number> {
      return ledger.expireReservations(now());
    },
  };
}
