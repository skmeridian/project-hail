import type { ProbingBreakerStore } from "../../src/core/breakers.js";
import { probeAttempts } from "../../src/core/breakers.js";
import type { BreakerRecord, BudgetScope, NewBreaker } from "../../src/core/types.js";

/** One audit line, as the Postgres store writes it. */
export interface BreakerAuditLine {
  readonly scope: BudgetScope;
  readonly scopeId: string;
  readonly action: "opened" | "replaced" | "closed";
  readonly actor: string;
}

/** A pause of a repository is listed under the repository of its thread. The fake knows no renames. */
function listedAs(given: NewBreaker): Omit<BreakerRecord, "openedAt"> {
  if (given.scope !== "repo") return given;
  const { threadKey, ...breaker } = given;
  return { ...breaker, scopeId: threadKey.slice(0, threadKey.lastIndexOf("#")) };
}

/**
 * In-memory breaker store with the same observable behaviour as the Postgres
 * one; both run the shared contract suite.
 */
export class FakeBreakerStore implements ProbingBreakerStore {
  readonly audit: BreakerAuditLine[] = [];
  private readonly rows = new Map<string, BreakerRecord>();

  constructor(private readonly now: () => Date) {}

  private static key(scope: BudgetScope, scopeId: string): string {
    return `${scope}\u0000${scopeId}`;
  }

  listOpen(at: Date): Promise<BreakerRecord[]> {
    const open = [...this.rows.values()].filter(
      (b) => b.until === null || b.until.getTime() > at.getTime(),
    );
    return Promise.resolve(open.sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime()));
  }

  open(given: NewBreaker): Promise<void> {
    const breaker = listedAs(given);
    const key = FakeBreakerStore.key(breaker.scope, breaker.scopeId);
    const action = this.rows.has(key) ? "replaced" : "opened";
    this.rows.set(key, { ...breaker, openedAt: this.now() });
    this.audit.push({ scope: breaker.scope, scopeId: breaker.scopeId, action, actor: "hail" });
    return Promise.resolve();
  }

  openIfAbsent(given: NewBreaker, at: Date): Promise<boolean> {
    const breaker = listedAs(given);
    const key = FakeBreakerStore.key(breaker.scope, breaker.scopeId);
    const existing = this.rows.get(key);
    const expired =
      existing !== undefined && existing.until !== null && existing.until.getTime() <= at.getTime();
    if (existing !== undefined && !expired) return Promise.resolve(false);
    this.rows.set(key, { ...breaker, openedAt: at });
    this.audit.push({
      scope: breaker.scope,
      scopeId: breaker.scopeId,
      action: "opened",
      actor: "hail",
    });
    return Promise.resolve(true);
  }

  get(scope: BudgetScope, scopeId: string): Promise<BreakerRecord | null> {
    return Promise.resolve(this.rows.get(FakeBreakerStore.key(scope, scopeId)) ?? null);
  }

  close(scope: BudgetScope, scopeId: string, actor: string): Promise<boolean> {
    const removed = this.rows.delete(FakeBreakerStore.key(scope, scopeId));
    if (removed) this.audit.push({ scope, scopeId, action: "closed", actor });
    return Promise.resolve(removed);
  }

  claimProbe(
    scope: BudgetScope,
    scopeId: string,
    at: Date,
    leaseUntil: Date,
  ): Promise<BreakerRecord | null> {
    const key = FakeBreakerStore.key(scope, scopeId);
    const row = this.rows.get(key);
    if (
      row === undefined ||
      row.until !== null ||
      row.nextProbeAt === null ||
      row.nextProbeAt.getTime() > at.getTime()
    ) {
      return Promise.resolve(null);
    }
    const claimed = { ...row, nextProbeAt: leaseUntil };
    this.rows.set(key, claimed);
    return Promise.resolve(claimed);
  }

  probeFailed(scope: BudgetScope, scopeId: string, nextProbeAt: Date): Promise<void> {
    const key = FakeBreakerStore.key(scope, scopeId);
    const row = this.rows.get(key);
    if (row !== undefined) {
      const detail = { ...row.detail, probeAttempts: probeAttempts(row) + 1 };
      this.rows.set(key, { ...row, nextProbeAt, detail });
    }
    return Promise.resolve();
  }
}
