import type { AuditEntry, AuditFilter, AuditRow, AuditStore } from "../../src/authz/audit.js";
import { decideSpend } from "../../src/authz/rateLimit.js";
import type { CommandSpendStore, RateDecision, SpendRequest } from "../../src/authz/rateLimit.js";

/**
 * In-memory `CommandSpendStore`. It applies the same `decideSpend` as the
 * Postgres store. `failWith` makes every call throw, for the fail-closed path.
 */
export class MemoryCommandSpendStore implements CommandSpendStore {
  failWith: Error | null = null;
  private rows: { spendId: string; actorKey: string; prKey: string; at: Date }[] = [];

  spend(request: SpendRequest): Promise<RateDecision> {
    if (this.failWith !== null) return Promise.reject(this.failWith);
    const decision = decideSpend(request, {
      alreadySpent: this.rows.some((row) => row.spendId === request.spendId),
      actorTimes: this.rows.filter((row) => row.actorKey === request.actorKey).map((row) => row.at),
      prTimes: this.rows.filter((row) => row.prKey === request.prKey).map((row) => row.at),
    });
    if (decision.allowed && !decision.replay) {
      this.rows.push({
        spendId: request.spendId,
        actorKey: request.actorKey,
        prKey: request.prKey,
        at: request.at,
      });
    }
    return Promise.resolve(decision);
  }

  prune(before: Date, limit: number): Promise<number> {
    const doomed = this.rows.filter((row) => row.at.getTime() < before.getTime()).slice(0, limit);
    this.rows = this.rows.filter((row) => !doomed.includes(row));
    return Promise.resolve(doomed.length);
  }

  /** Number of spend records. */
  get size(): number {
    return this.rows.length;
  }
}

/** In-memory `AuditStore`: rows can be appended and pruned by age, never changed. */
export class MemoryAuditStore implements AuditStore {
  failWith: Error | null = null;
  private rows: AuditRow[] = [];
  private nextId = 1;

  constructor(private readonly now: () => Date = () => new Date()) {}

  append(entry: AuditEntry): Promise<void> {
    if (this.failWith !== null) return Promise.reject(this.failWith);
    this.rows.push({
      id: String(this.nextId++),
      at: this.now(),
      actor: entry.actor,
      actorId: entry.actorId ?? null,
      actorKind: entry.actorKind,
      role: entry.role ?? null,
      action: entry.action,
      outcome: entry.outcome,
      reason: entry.reason ?? null,
      repo: entry.repo ?? null,
      pr: entry.pr ?? null,
      threadKey: entry.threadKey ?? null,
      oldValue: entry.oldValue ?? null,
      newValue: entry.newValue ?? null,
      detail: entry.detail ?? null,
    });
    return Promise.resolve();
  }

  list(filter: AuditFilter = {}): Promise<AuditRow[]> {
    const rows = this.rows
      .filter(
        (row) =>
          (filter.threadKey === undefined || row.threadKey === filter.threadKey) &&
          (filter.actor === undefined || row.actor === filter.actor) &&
          (filter.outcome === undefined || row.outcome === filter.outcome),
      )
      .reverse()
      .slice(0, filter.limit ?? 100);
    return Promise.resolve(rows);
  }

  prune(olderThan: Date, limit: number): Promise<number> {
    const doomed = new Set(
      this.rows
        .filter((row) => row.at.getTime() < olderThan.getTime())
        .slice(0, limit)
        .map((row) => row.id),
    );
    this.rows = this.rows.filter((row) => !doomed.has(row.id));
    return Promise.resolve(doomed.size);
  }
}
