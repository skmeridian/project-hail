import { DEFAULT_STALE_RESERVATION_SECONDS } from "../../src/core/effects.js";
import { EffectNotSentError, LEFT_FIELD, neverLeft } from "../../src/core/types.js";
import type { EffectLedger, EffectRecord, EffectState, JsonObject } from "../../src/core/types.js";
import type { Lease, NewJob, OnceOptions, OnceResult } from "../../src/core/types.js";
import type { PhaseGuard, Thread, ThreadFilter, ThreadPhase } from "../../src/core/types.js";
import type { ThreadStore } from "../../src/core/types.js";
import type { WaitOptions, WaitRecord, WaitStore, WaitTrigger } from "../../src/core/types.js";
import { expiryNoticeJob, followUpJob, waitRefusal } from "../../src/core/waits.js";
import type {
  LimitGrant,
  LimitGrantStore,
  OptInStore,
  OptInTime,
} from "../../src/pipeline/handlers/deps.js";

type Now = () => Date;

type StoredEffect = Omit<EffectRecord, "readAt">;

/** After this a reservation belongs to a process that is gone. */
const STALE_RESERVATION_MS = DEFAULT_STALE_RESERVATION_SECONDS * 1000;

/**
 * In-memory {@link EffectLedger}. Keeps the contract's promises: a key runs
 * at most once, a throw leaves the effect `attempted` (only
 * `EffectNotSentError` releases it), an `attempted` effect is settled by the
 * probe and never repeated blind, and states only move forward.
 * `leaseLost` makes every fenced write refuse, as after a reap.
 */
export class MemoryEffectLedger implements EffectLedger {
  leaseLost = false;
  private readonly rows = new Map<string, StoredEffect>();

  constructor(private readonly now: Now = () => new Date()) {}

  private id(threadKey: string, kind: string, key: string): string {
    return JSON.stringify([threadKey, kind, key]);
  }

  private put(threadKey: string, kind: string, key: string, patch: Partial<StoredEffect>): void {
    const id = this.id(threadKey, kind, key);
    const base: StoredEffect = this.rows.get(id) ?? {
      threadKey,
      kind,
      key,
      state: "reserved",
      head: null,
      detail: null,
      updatedAt: this.now(),
    };
    this.rows.set(id, { ...base, ...patch, updatedAt: this.now() });
  }

  /** Every row, for assertions. */
  all(): EffectRecord[] {
    return [...this.rows.values()].map((row) => ({ ...row, readAt: this.now() }));
  }

  /** Seeds a row in a given state, as an earlier job would have left it. */
  seed(threadKey: string, kind: string, key: string, state: EffectState, head?: string): void {
    this.put(threadKey, kind, key, { state, head: head ?? null });
  }

  get(threadKey: string, kind: string, key: string): Promise<EffectRecord | null> {
    const row = this.rows.get(this.id(threadKey, kind, key));
    return Promise.resolve(row === undefined ? null : { ...row, readAt: this.now() });
  }

  list(
    kind: string,
    where: { readonly threadKey: string } | { readonly keys: readonly string[] },
  ): Promise<EffectRecord[]> {
    const wanted = (row: Pick<EffectRecord, "threadKey" | "kind" | "key">): boolean =>
      row.kind === kind &&
      ("threadKey" in where ? row.threadKey === where.threadKey : where.keys.includes(row.key));
    const rows = [...this.rows.values()].filter(wanted);
    return Promise.resolve(rows.map((row) => ({ ...row, readAt: this.now() })));
  }

  async has(threadKey: string, kind: string, key: string): Promise<boolean> {
    return (await this.get(threadKey, kind, key))?.state === "confirmed";
  }

  async record(
    threadKey: string,
    kind: string,
    key: string,
    detail?: JsonObject,
  ): Promise<boolean> {
    if (await this.has(threadKey, kind, key)) return false;
    this.put(threadKey, kind, key, { state: "confirmed", detail: detail ?? null });
    return true;
  }

  async reserve(
    threadKey: string,
    kind: string,
    key: string,
    head?: string,
  ): Promise<{ reserved: true } | { reserved: false; existing: EffectRecord }> {
    const existing = await this.get(threadKey, kind, key);
    // As in the real store, a reservation that nobody went on with is taken over.
    const stale =
      existing?.state === "reserved" &&
      this.now().getTime() - existing.updatedAt.getTime() > STALE_RESERVATION_MS;
    if (existing !== null && !stale) return { reserved: false, existing };
    this.put(threadKey, kind, key, { head: head ?? null });
    return { reserved: true };
  }

  async markAttempted(
    threadKey: string,
    kind: string,
    key: string,
    lease?: Lease,
    saysWhenLeaving = false,
  ): Promise<boolean> {
    const row = await this.get(threadKey, kind, key);
    if (row?.state !== "reserved" || (lease !== undefined && this.leaseLost)) return false;
    const detail = saysWhenLeaving ? { [LEFT_FIELD]: false } : row.detail;
    this.put(threadKey, kind, key, { state: "attempted", detail });
    return true;
  }

  async markLeaving(
    ...[threadKey, kind, key]: Parameters<EffectLedger["markLeaving"]>
  ): Promise<boolean> {
    const row = await this.get(threadKey, kind, key);
    if (row?.state !== "attempted" || this.leaseLost) return false;
    const id = this.id(threadKey, kind, key);
    this.rows.set(id, { ...row, detail: { ...row.detail, [LEFT_FIELD]: true } });
    return true;
  }

  async takeBackNeverLeft(
    ...[threadKey, kind, key]: Parameters<EffectLedger["takeBackNeverLeft"]>
  ): Promise<boolean> {
    const row = await this.get(threadKey, kind, key);
    if (this.leaseLost) return false;
    return neverLeft(row) && this.rows.delete(this.id(threadKey, kind, key));
  }

  confirm(threadKey: string, kind: string, key: string, detail?: JsonObject): Promise<void> {
    this.put(threadKey, kind, key, {
      state: "confirmed",
      ...(detail === undefined ? {} : { detail }),
    });
    return Promise.resolve();
  }

  async release(
    threadKey: string,
    kind: string,
    key: string,
    provenAbsent?: boolean,
    lease?: Lease,
  ): Promise<boolean> {
    if (lease !== undefined && this.leaseLost) return false;
    const row = await this.get(threadKey, kind, key);
    const allowed =
      row?.state === "reserved" || (row?.state === "attempted" && provenAbsent === true);
    return allowed && this.rows.delete(this.id(threadKey, kind, key));
  }

  clearHead(threadKey: string, kind: string, head: string): Promise<number> {
    let removed = 0;
    for (const [id, row] of this.rows) {
      if (row.threadKey !== threadKey || row.kind !== kind || row.head !== head) continue;
      this.rows.delete(id);
      removed += 1;
    }
    return Promise.resolve(removed);
  }

  async once<T>(
    threadKey: string,
    kind: string,
    key: string,
    fn: () => Promise<T>,
    options: OnceOptions<T> = {},
  ): Promise<OnceResult<T>> {
    const taken = await this.reserve(threadKey, kind, key, options.head);
    if (!taken.reserved) {
      const state = taken.existing.state;
      if (state !== "attempted" || options.probe === undefined) return { ran: false, state };
      if ((await options.probe()).happened) {
        await this.confirm(threadKey, kind, key);
        return { ran: false, state: "confirmed" };
      }
      await this.release(threadKey, kind, key, true);
      await this.reserve(threadKey, kind, key, options.head);
    }
    if (!(await this.markAttempted(threadKey, kind, key, options.lease))) {
      await this.release(threadKey, kind, key);
      return { ran: false, leaseLost: true };
    }
    try {
      const value = await fn();
      await this.confirm(threadKey, kind, key);
      return { ran: true, value };
    } catch (error) {
      if (error instanceof EffectNotSentError) await this.release(threadKey, kind, key, true);
      throw error;
    }
  }
}

/**
 * In-memory {@link WaitStore}. A resumed or expired wait hands its follow-up
 * to `enqueue` (the job store), and a wait decided on another head is dropped
 * without one, as the contract requires.
 */
export class MemoryWaitStore implements WaitStore {
  private rows: WaitRecord[] = [];

  constructor(
    private readonly enqueue: (job: NewJob) => Promise<unknown>,
    private readonly now: Now = () => new Date(),
  ) {}

  wait(
    threadKey: string,
    head: string,
    reason: string,
    resumeOn: readonly WaitTrigger[],
    expiresAt?: Date,
    options: WaitOptions = {},
  ): Promise<void> {
    const refusal = waitRefusal(reason, options);
    if (refusal !== null) return Promise.reject(refusal);
    this.rows = this.rows.filter(
      (row) => !(row.threadKey === threadKey && row.head === head && row.reason === reason),
    );
    const record: WaitRecord = {
      threadKey,
      head,
      reason,
      resumeOn: [...resumeOn],
      createdAt: this.now(),
      expiresAt: expiresAt ?? null,
      ...options,
    };
    this.rows.push(record);
    return Promise.resolve();
  }

  private async handOver(wait: WaitRecord): Promise<void> {
    const next = wait.followUp;
    if (next === undefined) return;
    await this.enqueue({
      kind: next.kind,
      threadKey: wait.threadKey,
      dedupeKey: next.dedupeKey ?? `${wait.threadKey}:${next.kind}`,
      payload: next.payload,
    });
  }

  async resume(threadKey: string, trigger: WaitTrigger, head: string): Promise<WaitRecord[]> {
    const taken = this.rows.filter(
      (row) => row.threadKey === threadKey && row.resumeOn.includes(trigger),
    );
    this.rows = this.rows.filter((row) => !taken.includes(row));
    const current = taken.filter((row) => row.head === head);
    for (const wait of current) await this.handOver(wait);
    return current;
  }

  list(threadKey: string): Promise<WaitRecord[]> {
    return Promise.resolve(this.rows.filter((row) => row.threadKey === threadKey));
  }

  async takeExpired(now: Date, limit: number): Promise<WaitRecord[]> {
    const due = this.rows
      .filter((row) => row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime())
      .slice(0, limit);
    this.rows = this.rows.filter((row) => !due.includes(row));
    for (const wait of due) {
      const next = wait.onExpiry === "notice" ? null : followUpJob(wait);
      await this.enqueue(next ?? expiryNoticeJob(wait));
    }
    return due;
  }

  clear(threadKey: string): Promise<number> {
    const before = this.rows.length;
    this.rows = this.rows.filter((row) => row.threadKey !== threadKey);
    return Promise.resolve(before - this.rows.length);
  }
}

/** In-memory {@link ThreadStore} with real compare-and-set on cycle, phase guard and head. No re-keying on rename. */
export class MemoryThreadStore implements ThreadStore {
  private readonly rows = new Map<string, Thread>();

  constructor(private readonly now: Now = () => new Date()) {}

  private change(threadKey: string, patch: Partial<Thread>): void {
    const row = this.rows.get(threadKey);
    if (row !== undefined) this.rows.set(threadKey, { ...row, ...patch, updatedAt: this.now() });
  }

  get(threadKey: string): Promise<Thread | null> {
    return Promise.resolve(this.rows.get(threadKey) ?? null);
  }

  ensure(threadKey: string, repo: string, pr: number, repoId?: string): Promise<Thread> {
    const existing = this.rows.get(threadKey);
    if (existing !== undefined) return Promise.resolve(existing);
    const row: Thread = {
      threadKey,
      repo,
      pr,
      cycle: 0,
      phase: "idle",
      headSha: null,
      repoId: repoId ?? null,
      updatedAt: this.now(),
    };
    this.rows.set(threadKey, row);
    return Promise.resolve(row);
  }

  beginCycle(threadKey: string, expectedCycle: number): Promise<number | null> {
    if (this.rows.get(threadKey)?.cycle !== expectedCycle) return Promise.resolve(null);
    this.change(threadKey, { cycle: expectedCycle + 1 });
    return Promise.resolve(expectedCycle + 1);
  }

  setPhase(threadKey: string, phase: ThreadPhase, guard: PhaseGuard = {}): Promise<boolean> {
    const row = this.rows.get(threadKey);
    const matches =
      row !== undefined &&
      (guard.cycle === undefined || guard.cycle === row.cycle) &&
      (guard.headSha === undefined || guard.headSha === row.headSha);
    if (matches) this.change(threadKey, { phase });
    return Promise.resolve(matches);
  }

  /** Threads recorded as closed. */
  readonly closed = new Set<string>();

  setClosed(threadKey: string, closed: boolean): Promise<void> {
    if (closed && this.rows.has(threadKey)) this.closed.add(threadKey);
    if (!closed) this.closed.delete(threadKey);
    return Promise.resolve();
  }

  setHead(threadKey: string, headSha: string, expectedPrevious: string | null): Promise<boolean> {
    const row = this.rows.get(threadKey);
    if (row === undefined || row.headSha !== expectedPrevious) return Promise.resolve(false);
    this.change(threadKey, { headSha });
    return Promise.resolve(true);
  }

  list(filter: ThreadFilter = {}): Promise<Thread[]> {
    const wanted = (row: Thread): boolean =>
      (filter.repo === undefined || row.repo === filter.repo) &&
      (filter.headSha === undefined || row.headSha === filter.headSha) &&
      (filter.phases === undefined || filter.phases.includes(row.phase));
    return Promise.resolve([...this.rows.values()].filter(wanted).slice(0, filter.limit));
  }
}

/** In-memory {@link OptInStore}. `failReads` makes `get` throw, to prove callers fail closed. */
export class MemoryOptInStore implements OptInStore {
  failReads = false;
  private readonly rows = new Map<string, OptInTime>();
  private readonly first = new Map<string, string>();
  /** Who opted each thread in, as first recorded; absent when no account was named. */
  readonly openedBy = new Map<string, string>();

  get(threadKey: string): Promise<(OptInTime & { since: string }) | null> {
    if (this.failReads) return Promise.reject(new Error("opt-in store unavailable"));
    const row = this.rows.get(threadKey);
    if (row === undefined) return Promise.resolve(null);
    return Promise.resolve({ ...row, since: this.first.get(threadKey) ?? row.at });
  }

  open(threadKey: string, at: string, byId?: string, stated = false): Promise<OptInTime> {
    if (!this.rows.has(threadKey) && byId !== undefined) this.openedBy.set(threadKey, byId);
    const row = this.rows.get(threadKey) ?? { at, stated };
    this.rows.set(threadKey, row);
    if (!this.first.has(threadKey)) this.first.set(threadKey, row.at);
    return Promise.resolve(row);
  }

  close(threadKey: string): Promise<void> {
    this.rows.delete(threadKey);
    this.openedBy.delete(threadKey);
    return Promise.resolve();
  }
}

/** In-memory {@link LimitGrantStore}; `grants` holds what was recorded. */
export class MemoryLimitGrantStore implements LimitGrantStore {
  readonly grants: LimitGrant[] = [];

  grant(grant: LimitGrant): Promise<boolean> {
    const known = this.grants.some(
      (entry) => entry.threadKey === grant.threadKey && entry.commentId === grant.commentId,
    );
    if (!known) this.grants.push(grant);
    return Promise.resolve(!known);
  }
}
