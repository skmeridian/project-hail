import type { HoldActor, HoldRecord, HoldStore } from "../../src/core/types.js";

/**
 * In-memory {@link HoldStore}. Keeps the contract's promises: `place` is
 * idempotent and never re-opens a lifted hold, `lift` keeps the first lifter,
 * and `active` throws while `failReads` is set so callers can prove they fail
 * closed.
 */
export class MemoryHoldStore implements HoldStore {
  failReads = false;
  private readonly rows = new Map<string, HoldRecord>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  place(
    threadKey: string,
    id: string,
    reason: string,
    by: HoldActor,
    saidAt: Date | null = null,
  ): Promise<HoldRecord> {
    const key = `${threadKey}\n${id}`;
    const existing = this.rows.get(key);
    if (existing !== undefined) return Promise.resolve(existing);
    const row: HoldRecord = {
      threadKey,
      id,
      reason,
      placedBy: { ...by },
      placedAt: this.now(),
      saidAt,
      liftedBy: null,
      liftedAt: null,
    };
    this.rows.set(key, row);
    return Promise.resolve(row);
  }

  lift(threadKey: string, id: string, by: HoldActor): Promise<boolean> {
    const key = `${threadKey}\n${id}`;
    const existing = this.rows.get(key);
    if (existing === undefined || existing.liftedAt !== null) return Promise.resolve(false);
    this.rows.set(key, { ...existing, liftedBy: { ...by }, liftedAt: this.now() });
    return Promise.resolve(true);
  }

  active(threadKey: string): Promise<HoldRecord[]> {
    if (this.failReads) return Promise.reject(new Error("holds are unreadable"));
    return Promise.resolve(this.of(threadKey).filter((row) => row.liftedAt === null));
  }

  history(threadKey: string): Promise<HoldRecord[]> {
    if (this.failReads) return Promise.reject(new Error("holds are unreadable"));
    return Promise.resolve(this.of(threadKey));
  }

  private of(threadKey: string): HoldRecord[] {
    return [...this.rows.values()].filter((row) => row.threadKey === threadKey);
  }
}
