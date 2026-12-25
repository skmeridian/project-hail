import { DEFAULT_WAIT_EXPIRY_SECONDS, byExpiryThenAge } from "../../src/core/waits.js";
import { expiryNoticeJob, followUpJob, waitRefusal } from "../../src/core/waits.js";
import type { WaitStoreOptions } from "../../src/core/waits.js";
import type {
  Clock,
  NewJob,
  WaitOptions,
  WaitRecord,
  WaitStore,
  WaitTrigger,
} from "../../src/core/types.js";

/** Where the fake puts follow-up jobs; `MemoryJobStore.enqueue` fits. */
export type EnqueueFollowUp = (job: NewJob) => Promise<unknown>;

/**
 * Parked threads in memory. Removing a wait and enqueueing its follow-up
 * happen in one synchronous step, which is this fake's "one transaction".
 */
export class MemoryWaitStore implements WaitStore {
  private waits: WaitRecord[] = [];
  private readonly defaultExpiryMs: number;

  constructor(
    private readonly clock: Pick<Clock, "now">,
    private readonly enqueue: EnqueueFollowUp = () => Promise.resolve(),
    options: Pick<WaitStoreOptions, "defaultExpirySeconds"> = {},
  ) {
    this.defaultExpiryMs =
      Math.max(1, options.defaultExpirySeconds ?? DEFAULT_WAIT_EXPIRY_SECONDS) * 1000;
  }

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
    const now = this.clock.now();
    const existing = this.waits.find((wait) => same(wait, threadKey, head, reason));
    const record: WaitRecord = {
      threadKey,
      head,
      reason,
      resumeOn: [...resumeOn],
      createdAt: existing?.createdAt ?? now,
      // Parking again never pushes the deadline out: the earlier expiry stands.
      expiresAt: earlier(
        existing?.expiresAt ?? null,
        expiresAt ?? new Date(now.getTime() + this.defaultExpiryMs),
      ),
      onExpiry: options.onExpiry ?? "resume",
      ...(options.followUp !== undefined ? { followUp: options.followUp } : {}),
    };
    this.waits = [...this.waits.filter((wait) => wait !== existing), record];
    return Promise.resolve();
  }

  async resume(threadKey: string, trigger: WaitTrigger, head: string): Promise<WaitRecord[]> {
    const removed = await this.take(
      (wait) => wait.threadKey === threadKey && wait.resumeOn.includes(trigger),
      (wait) => (wait.head === head ? followUpJob(wait) : null),
    );
    return removed.filter((wait) => wait.head === head);
  }

  list(threadKey: string): Promise<WaitRecord[]> {
    return Promise.resolve(this.waits.filter((wait) => wait.threadKey === threadKey));
  }

  takeExpired(now: Date, limit: number): Promise<WaitRecord[]> {
    const due = this.waits
      .filter((wait) => wait.expiresAt !== null && wait.expiresAt <= now)
      .sort((a, b) => (a.expiresAt?.getTime() ?? 0) - (b.expiresAt?.getTime() ?? 0))
      .slice(0, Math.max(0, Math.floor(limit)));
    return this.take(
      (wait) => due.includes(wait),
      (wait) => (wait.onExpiry === "notice" ? null : followUpJob(wait)) ?? expiryNoticeJob(wait),
    );
  }

  clear(threadKey: string): Promise<number> {
    const before = this.waits.length;
    this.waits = this.waits.filter((wait) => wait.threadKey !== threadKey);
    return Promise.resolve(before - this.waits.length);
  }

  private async take(
    matches: (wait: WaitRecord) => boolean,
    jobFor: (wait: WaitRecord) => NewJob | null,
  ): Promise<WaitRecord[]> {
    const taken = this.waits.filter(matches).sort(byExpiryThenAge);
    this.waits = this.waits.filter((wait) => !taken.includes(wait));
    for (const wait of taken) {
      const job = jobFor(wait);
      if (job !== null) await this.enqueue(job);
    }
    return taken;
  }
}

function earlier(existing: Date | null, next: Date): Date {
  return existing !== null && existing < next ? existing : next;
}

function same(wait: WaitRecord, threadKey: string, head: string, reason: string): boolean {
  return wait.threadKey === threadKey && wait.head === head && wait.reason === reason;
}
