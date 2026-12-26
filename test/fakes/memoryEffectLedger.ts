import { DEFAULT_STALE_RESERVATION_SECONDS, runOnce } from "../../src/core/effects.js";
import type { EffectLedgerOptions } from "../../src/core/effects.js";
import type {
  Clock,
  EffectLedger,
  EffectRecord,
  JsonObject,
  Lease,
  OnceOptions,
  OnceResult,
} from "../../src/core/types.js";

/** Tells the fake whether a lease still holds. */
export type LeaseCheck = (lease: Lease) => boolean | Promise<boolean>;

/**
 * The effect ledger in memory. It shares `runOnce` with the Postgres ledger
 * and applies the same transition rules, so it passes the same suite.
 */
export class MemoryEffectLedger implements EffectLedger {
  private readonly rows = new Map<string, Omit<EffectRecord, "readAt">>();
  private readonly staleMs: number;

  constructor(
    private readonly clock: Pick<Clock, "now">,
    private readonly leaseHolds: LeaseCheck = () => true,
    options: EffectLedgerOptions = {},
  ) {
    this.staleMs =
      Math.max(1, options.staleReservationSeconds ?? DEFAULT_STALE_RESERVATION_SECONDS) * 1000;
  }

  once<T>(
    threadKey: string,
    kind: string,
    key: string,
    fn: () => Promise<T>,
    options?: OnceOptions<T>,
  ): Promise<OnceResult<T>> {
    return runOnce(this, threadKey, kind, key, fn, options);
  }

  has(threadKey: string, kind: string, key: string): Promise<boolean> {
    return Promise.resolve(this.rows.get(id(threadKey, kind, key))?.state === "confirmed");
  }

  record(threadKey: string, kind: string, key: string, detail?: JsonObject): Promise<boolean> {
    const existing = this.rows.get(id(threadKey, kind, key));
    if (existing?.state === "confirmed") return Promise.resolve(false);
    this.put(threadKey, kind, key, {
      state: "confirmed",
      head: existing?.head ?? null,
      detail: detail ?? existing?.detail ?? null,
    });
    return Promise.resolve(true);
  }

  get(threadKey: string, kind: string, key: string): Promise<EffectRecord | null> {
    const row = this.rows.get(id(threadKey, kind, key));
    return Promise.resolve(row === undefined ? null : { ...row, readAt: this.clock.now() });
  }

  list(
    kind: string,
    where: { readonly threadKey: string } | { readonly keys: readonly string[] },
  ): Promise<EffectRecord[]> {
    const wanted = (row: Pick<EffectRecord, "threadKey" | "kind" | "key">): boolean =>
      row.kind === kind &&
      ("threadKey" in where ? row.threadKey === where.threadKey : where.keys.includes(row.key));
    const rows = [...this.rows.values()].filter(wanted);
    return Promise.resolve(rows.map((row) => ({ ...row, readAt: this.clock.now() })));
  }

  reserve(
    threadKey: string,
    kind: string,
    key: string,
    head?: string,
  ): Promise<
    { readonly reserved: true } | { readonly reserved: false; readonly existing: EffectRecord }
  > {
    const existing = this.rows.get(id(threadKey, kind, key));
    const stale =
      existing?.state === "reserved" &&
      existing.updatedAt.getTime() < this.clock.now().getTime() - this.staleMs;
    if (existing !== undefined && !stale) {
      const read = { ...existing, readAt: this.clock.now() };
      return Promise.resolve({ reserved: false, existing: read });
    }
    this.put(threadKey, kind, key, { state: "reserved", head: head ?? null, detail: null });
    return Promise.resolve({ reserved: true });
  }

  async markAttempted(
    threadKey: string,
    kind: string,
    key: string,
    lease?: Lease,
  ): Promise<boolean> {
    if (lease !== undefined && !(await this.leaseHolds(lease))) return false;
    const existing = this.rows.get(id(threadKey, kind, key));
    if (existing?.state !== "reserved") return false;
    this.put(threadKey, kind, key, { ...existing, state: "attempted" });
    return true;
  }

  confirm(threadKey: string, kind: string, key: string, detail?: JsonObject): Promise<void> {
    const existing = this.rows.get(id(threadKey, kind, key));
    this.put(threadKey, kind, key, {
      state: "confirmed",
      head: existing?.head ?? null,
      detail: detail ?? existing?.detail ?? null,
    });
    return Promise.resolve();
  }

  release(threadKey: string, kind: string, key: string, provenAbsent = false): Promise<boolean> {
    const existing = this.rows.get(id(threadKey, kind, key));
    const allowed =
      existing?.state === "reserved" || (provenAbsent && existing?.state === "attempted");
    if (!allowed) return Promise.resolve(false);
    this.rows.delete(id(threadKey, kind, key));
    return Promise.resolve(true);
  }

  clearHead(threadKey: string, kind: string, head: string): Promise<number> {
    let removed = 0;
    for (const [rowId, row] of this.rows) {
      if (row.threadKey !== threadKey || row.kind !== kind || row.head !== head) continue;
      this.rows.delete(rowId);
      removed += 1;
    }
    return Promise.resolve(removed);
  }

  private put(
    threadKey: string,
    kind: string,
    key: string,
    fields: Pick<EffectRecord, "state" | "head" | "detail">,
  ): void {
    this.rows.set(id(threadKey, kind, key), {
      threadKey,
      kind,
      key,
      state: fields.state,
      head: fields.head,
      detail: fields.detail,
      updatedAt: this.clock.now(),
    });
  }
}

function id(threadKey: string, kind: string, key: string): string {
  return JSON.stringify([threadKey, kind, key]);
}
