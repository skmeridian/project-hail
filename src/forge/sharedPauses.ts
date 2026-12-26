import type { ForgePause, ForgePauseStore } from "../core/forgePauses.js";
import type { Clock, Logger } from "../core/types.js";
import { AFTER_SECONDARY_LIMIT, LONGEST_PAUSE_MS, RateBudgetTracker } from "./rateBudget.js";
import type { RateLimitSignal } from "./rateBudget.js";

/** How old a process's copy of the shared pauses may be before a request reads them again. */
export const PAUSES_FRESH_MS = 5_000;
/** The longest a request waits for the database. */
export const PAUSES_WAIT_MS = 1_000;

/**
 * The trackers of all accounts this process uses, and their exchange with the
 * other processes: what one was refused, all stop asking for.
 *
 * Invariants:
 * - The database is a help, not a condition. When it fails or does not answer
 *   within {@link PAUSES_WAIT_MS}, the request goes on with what this process
 *   knows, and one log line says so until an exchange works again. This check
 *   does not fail closed because the code host still refuses by itself.
 * - While a query hangs no other one is begun, and no request waits.
 * - A pause that could not be written is written with the next exchange.
 */
export class SharedPauses {
  private readonly trackers = new Map<string, RateBudgetTracker>();
  /** Pauses that this process met and has not written yet, by forge, holder and bucket. */
  private readonly unsent = new Map<string, Omit<ForgePause, "leftMs"> & RateLimitSignal>();
  private store: ForgePauseStore | undefined;
  private readAt = -Infinity;
  /** The newest exchange, however long it takes. */
  private last: Promise<void> = Promise.resolve();
  /** The same, given up after {@link PAUSES_WAIT_MS}. */
  private waiting: Promise<void> = Promise.resolve();
  private hangs = false;
  private failed = false;

  constructor(private readonly deps: { readonly clock: Clock; readonly log: Logger }) {}

  /** Begins to share. Until then the process is alone. */
  use(store: ForgePauseStore): void {
    this.store = store;
  }

  /** The tracker of one account or installation (`holder`) at the forge with this API address. */
  tracker(forge: string, holder: string): RateBudgetTracker {
    const key = JSON.stringify([forge, holder]);
    const known = this.trackers.get(key);
    if (known !== undefined) return known;
    const tracker = new RateBudgetTracker({
      met: (bucket, signal) => {
        const pause = { ...signal, forge, holder, bucket };
        this.unsent.set(JSON.stringify([forge, holder, bucket]), pause);
      },
      refresh: () =>
        this.deps.clock.now().getTime() - this.readAt < PAUSES_FRESH_MS
          ? this.waiting
          : this.exchange(),
      share: () => this.exchange(),
    });
    this.trackers.set(key, tracker);
    return tracker;
  }

  /** When the last pause of writes at this forge ends or ended, in epoch milliseconds. */
  lastWritePauseEnd(forge: string): number {
    let end = -Infinity;
    for (const [key, tracker] of this.trackers) {
      const [at] = JSON.parse(key) as [string, string];
      if (at === forge) end = Math.max(end, tracker.writesPausedUntil);
    }
    return end;
  }

  private exchange(): Promise<void> {
    const { store } = this;
    if (store === undefined || this.hangs) return Promise.resolve();
    this.readAt = this.deps.clock.now().getTime();
    this.last = this.last.then(() => this.writeAndRead(store));
    this.waiting = this.atMost(this.last);
    return this.waiting;
  }

  private async writeAndRead(store: ForgePauseStore): Promise<void> {
    const now = (): number => this.deps.clock.now().getTime();
    try {
      for (const [key, pause] of [...this.unsent]) {
        const { forge, holder, bucket, scope, resetAt } = pause;
        const leftMs = Math.min(resetAt.getTime() - now(), LONGEST_PAUSE_MS);
        if (leftMs > 0) await store.extend({ forge, holder, bucket, scope, leftMs });
        if (this.unsent.get(key) === pause) this.unsent.delete(key);
      }
      for (const pause of await store.read(AFTER_SECONDARY_LIMIT.slowMs, LONGEST_PAUSE_MS)) {
        const { forge, holder, bucket, scope, leftMs } = pause;
        this.tracker(forge, holder).learn(bucket, { scope, resetAt: new Date(now() + leftMs) });
      }
      this.failed = false;
    } catch (error) {
      this.sayFailed(error instanceof Error ? error.name : "unknown");
    } finally {
      this.hangs = false;
    }
  }

  private atMost(work: Promise<void>): Promise<void> {
    return new Promise((resolve) => {
      const timer = this.deps.clock.setTimer(() => {
        this.hangs = true;
        this.sayFailed("no answer");
        resolve();
      }, PAUSES_WAIT_MS);
      void work.then(() => {
        timer.cancel();
        resolve();
      });
    });
  }

  private sayFailed(error: string): void {
    if (!this.failed) this.deps.log.event("forge.pauses-not-shared.warn", { error });
    this.failed = true;
  }
}
