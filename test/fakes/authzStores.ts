import type { AuditEntry, AuditFilter, AuditRow, AuditStore } from "../../src/authz/audit.js";
import type { CounterStore } from "../../src/authz/rateLimit.js";

/** In-memory `CounterStore`. `failWith` makes every call throw, for the fail-closed path. */
export class MemoryCounterStore implements CounterStore {
  failWith: Error | null = null;
  private readonly rows = new Map<string, { count: number; expiresAt: number }>();

  increment(key: string, windowStart: Date, expiresAt: Date): Promise<number> {
    if (this.failWith !== null) return Promise.reject(this.failWith);
    const id = `${key}@${String(windowStart.getTime())}`;
    const count = (this.rows.get(id)?.count ?? 0) + 1;
    this.rows.set(id, { count, expiresAt: expiresAt.getTime() });
    return Promise.resolve(count);
  }

  prune(now: Date, limit: number): Promise<number> {
    let removed = 0;
    for (const [id, row] of this.rows) {
      if (removed >= limit) break;
      if (row.expiresAt < now.getTime()) {
        this.rows.delete(id);
        removed += 1;
      }
    }
    return Promise.resolve(removed);
  }

  /** Number of live counter rows. */
  get size(): number {
    return this.rows.size;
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
