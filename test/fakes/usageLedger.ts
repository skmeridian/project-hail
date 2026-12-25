import type {
  LedgerEntry,
  UsageFilter,
  UsageLedger,
  UsageReservation,
  UsageRollup,
  UsageSettlement,
  UsageTotals,
} from "../../src/core/usage.js";
import {
  expiredEntry,
  matchesUsageFilter,
  reservationEntry,
  settledEntry,
  sumUsage,
} from "../../src/core/usage.js";

/**
 * In-memory usage ledger with the same observable behaviour as the Postgres
 * one: idempotent `reserve`, `settle` once from `reserved` or `expired`,
 * reservations counted as spend, expired ones included, `release` of any
 * unsettled row.
 */
export class FakeUsageLedger implements UsageLedger {
  readonly rows = new Map<string, LedgerEntry>();

  /** The fake knows no renames. */
  currentNames(threadKey: string, repo: string): Promise<{ threadKey: string; repo: string }> {
    return Promise.resolve({ threadKey, repo });
  }

  reserve(reservation: UsageReservation): Promise<boolean> {
    if (this.rows.has(reservation.runId)) return Promise.resolve(false);
    this.rows.set(reservation.runId, reservationEntry(reservation));
    return Promise.resolve(true);
  }

  settle(runId: string, settlement: UsageSettlement, settledAt: Date): Promise<boolean> {
    const row = this.rows.get(runId);
    if (row === undefined || row.state === "settled") return Promise.resolve(false);
    this.rows.set(runId, settledEntry(row, settlement, settledAt));
    return Promise.resolve(true);
  }

  release(runId: string): Promise<boolean> {
    const state = this.rows.get(runId)?.state;
    const unsettled = state === "reserved" || state === "expired";
    if (unsettled) this.rows.delete(runId);
    return Promise.resolve(unsettled);
  }

  expireReservations(now: Date): Promise<number> {
    let changed = 0;
    for (const [runId, row] of this.rows) {
      if (row.state === "reserved" && row.expiresAt.getTime() <= now.getTime()) {
        this.rows.set(runId, expiredEntry(row, now));
        changed += 1;
      }
    }
    return Promise.resolve(changed);
  }

  get(runId: string): Promise<LedgerEntry | null> {
    return Promise.resolve(this.rows.get(runId) ?? null);
  }

  private select(filter: UsageFilter): LedgerEntry[] {
    return [...this.rows.values()].filter((row) => matchesUsageFilter(row, filter));
  }

  totals(filter: UsageFilter): Promise<UsageTotals> {
    return Promise.resolve(sumUsage(this.select(filter)));
  }

  private rollup(filter: UsageFilter, keyOf: (row: LedgerEntry) => string | null): UsageRollup[] {
    const groups = new Map<string, LedgerEntry[]>();
    for (const row of this.select(filter)) {
      const key = keyOf(row);
      if (key === null) continue;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    return [...groups].map(([key, rows]) => ({ key, ...sumUsage(rows) }));
  }

  byDay(filter: UsageFilter): Promise<UsageRollup[]> {
    const days = this.rollup(filter, (row) => row.at.toISOString().slice(0, 10));
    return Promise.resolve(days.sort((a, b) => a.key.localeCompare(b.key)));
  }

  byThread(filter: UsageFilter): Promise<UsageRollup[]> {
    const threads = this.rollup(filter, (row) => row.threadKey);
    return Promise.resolve(
      threads.sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key)),
    );
  }
}
