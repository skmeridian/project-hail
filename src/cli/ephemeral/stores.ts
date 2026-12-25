/**
 * State stores that live in this process's memory and are gone when it
 * exits. They exist only so the worker can be composed and exercised before
 * the Postgres stores for threads, waits, the effect ledger, holds, opt-ins,
 * limit grants and command consent are in the tree.
 *
 * Invariant protected by the composition root, not here: these are used only
 * when the operator passed `--ephemeral-state`, only for repositories in
 * shadow mode, and never silently. Used for live work they would break
 * "all state lives in Postgres": an effect recorded here is forgotten at
 * exit and would be repeated by the next process. Delete this file when the
 * Postgres stores land.
 */
import { EffectNotSentError } from "../../core/types.js";
import type { EffectLedger, EffectRecord, EffectState, JsonObject } from "../../core/types.js";
import type { HoldActor, HoldRecord, HoldStore } from "../../core/types.js";
import type { Lease, NewJob, OnceOptions, OnceResult } from "../../core/types.js";
import type { PhaseGuard, Thread, ThreadPhase, ThreadStore } from "../../core/types.js";
import type { WaitOptions, WaitRecord, WaitStore, WaitTrigger } from "../../core/types.js";
import type {
  CommandConsentEntry,
  CommandConsentRecord,
  CommandConsentStore,
} from "../../pipeline/consent/index.js";
import type { LimitGrant, LimitGrantStore, OptInStore } from "../../pipeline/handlers/deps.js";

type Now = () => Date;

/**
 * In-memory {@link EffectLedger}. Keeps the contract's promises: a key runs
 * at most once, a throw leaves the effect `attempted` (only
 * `EffectNotSentError` releases it), an `attempted` effect is settled by the
 * probe and never repeated blind, and states only move forward.
 */
export class EphemeralEffectLedger implements EffectLedger {
  private readonly rows = new Map<string, EffectRecord>();

  constructor(private readonly now: Now = () => new Date()) {}

  private id(threadKey: string, kind: string, key: string): string {
    return JSON.stringify([threadKey, kind, key]);
  }

  private put(threadKey: string, kind: string, key: string, patch: Partial<EffectRecord>): void {
    const id = this.id(threadKey, kind, key);
    const base: EffectRecord = this.rows.get(id) ?? {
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
    return [...this.rows.values()];
  }

  /** Seeds a row in a given state, as an earlier job would have left it. */
  seed(threadKey: string, kind: string, key: string, state: EffectState, head?: string): void {
    this.put(threadKey, kind, key, { state, head: head ?? null });
  }

  get(threadKey: string, kind: string, key: string): Promise<EffectRecord | null> {
    return Promise.resolve(this.rows.get(this.id(threadKey, kind, key)) ?? null);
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
    if (existing !== null) return { reserved: false, existing };
    this.put(threadKey, kind, key, { head: head ?? null });
    return { reserved: true };
  }

  async markAttempted(
    threadKey: string,
    kind: string,
    key: string,
    lease?: Lease,
  ): Promise<boolean> {
    const row = await this.get(threadKey, kind, key);
    if (row?.state !== "reserved") return false;
    this.put(threadKey, kind, key, { state: "attempted" });
    return true;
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
  ): Promise<boolean> {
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
export class EphemeralWaitStore implements WaitStore {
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
    for (const wait of due) if (wait.onExpiry !== "notice") await this.handOver(wait);
    return due;
  }

  clear(threadKey: string): Promise<number> {
    const before = this.rows.length;
    this.rows = this.rows.filter((row) => row.threadKey !== threadKey);
    return Promise.resolve(before - this.rows.length);
  }
}

/** In-memory {@link ThreadStore} with real compare-and-set on cycle, phase guard and head. No re-keying on rename. */
export class EphemeralThreadStore implements ThreadStore {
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

  setHead(threadKey: string, headSha: string, expectedPrevious: string | null): Promise<boolean> {
    const row = this.rows.get(threadKey);
    if (row === undefined || row.headSha !== expectedPrevious) return Promise.resolve(false);
    this.change(threadKey, { headSha });
    return Promise.resolve(true);
  }

  list(): Promise<Thread[]> {
    return Promise.resolve([...this.rows.values()]);
  }
}

/** In-memory {@link OptInStore}. */
export class EphemeralOptInStore implements OptInStore {
  private readonly rows = new Map<string, { at: string }>();

  get(threadKey: string): Promise<{ at: string } | null> {
    return Promise.resolve(this.rows.get(threadKey) ?? null);
  }

  open(threadKey: string, at: string): Promise<{ at: string }> {
    const row = this.rows.get(threadKey) ?? { at };
    this.rows.set(threadKey, row);
    return Promise.resolve(row);
  }

  close(threadKey: string): Promise<void> {
    this.rows.delete(threadKey);
    return Promise.resolve();
  }
}

/** In-memory {@link LimitGrantStore}; `grants` holds what was recorded. */
export class EphemeralLimitGrantStore implements LimitGrantStore {
  readonly grants: LimitGrant[] = [];

  grant(grant: LimitGrant): Promise<boolean> {
    const known = this.grants.some(
      (entry) => entry.threadKey === grant.threadKey && entry.commentId === grant.commentId,
    );
    if (!known) this.grants.push(grant);
    return Promise.resolve(!known);
  }
}

/**
 * In-memory {@link HoldStore}. Keeps the contract's promises: `place` is
 * idempotent and never re-opens a lifted hold, and `lift` keeps the first lifter.
 */
export class EphemeralHoldStore implements HoldStore {
  private readonly rows = new Map<string, HoldRecord>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  place(threadKey: string, id: string, reason: string, by: HoldActor): Promise<HoldRecord> {
    const key = `${threadKey}\n${id}`;
    const existing = this.rows.get(key);
    if (existing !== undefined) return Promise.resolve(existing);
    const row: HoldRecord = {
      threadKey,
      id,
      reason,
      placedBy: { ...by },
      placedAt: this.now(),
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
    return Promise.resolve(this.of(threadKey).filter((row) => row.liftedAt === null));
  }

  history(threadKey: string): Promise<HoldRecord[]> {
    return Promise.resolve(this.of(threadKey));
  }

  private of(threadKey: string): HoldRecord[] {
    return [...this.rows.values()].filter((row) => row.threadKey === threadKey);
  }
}

/** In-memory `CommandConsentStore`: an entry stays stale from `markStale` until the next `set`. */
export class EphemeralCommandConsentStore implements CommandConsentStore {
  private readonly entries = new Map<string, CommandConsentEntry>();

  get(threadKey: string): Promise<CommandConsentEntry> {
    return Promise.resolve(this.entries.get(threadKey) ?? { record: null, stale: false });
  }

  markStale(threadKey: string): Promise<void> {
    const record = this.entries.get(threadKey)?.record ?? null;
    this.entries.set(threadKey, { record, stale: true });
    return Promise.resolve();
  }

  set(threadKey: string, record: CommandConsentRecord | null): Promise<void> {
    this.entries.set(threadKey, { record, stale: false });
    return Promise.resolve();
  }
}
