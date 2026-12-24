import type { Clock, TimerHandle } from "../../src/core/types.js";

interface Pending {
  readonly at: number;
  readonly fn: () => void;
  cancelled: boolean;
}

/**
 * A manual clock. Time moves only when a test calls `advance`, so nothing
 * sleeps and timer order is deterministic (due time, then registration order).
 */
export class FakeClock implements Clock {
  private ms: number;
  private pending: Pending[] = [];

  constructor(start: Date = new Date("2026-01-01T00:00:00.000Z")) {
    this.ms = start.getTime();
  }

  now(): Date {
    return new Date(this.ms);
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        return;
      }
      const timer = this.setTimer(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          timer.cancel();
          reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        },
        { once: true },
      );
    });
  }

  setTimer(fn: () => void, ms: number): TimerHandle {
    const entry: Pending = { at: this.ms + Math.max(0, ms), fn, cancelled: false };
    this.pending.push(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
      },
    };
  }

  /** Moves time forward and fires every timer that became due, in order. */
  advance(ms: number): void {
    const target = this.ms + ms;
    for (;;) {
      const due = this.pending
        .filter((entry) => !entry.cancelled && entry.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      this.pending = this.pending.filter((entry) => entry !== due);
      this.ms = due.at;
      due.fn();
    }
    this.pending = this.pending.filter((entry) => !entry.cancelled);
    this.ms = target;
  }

  /** Timers not yet fired or cancelled. */
  get pendingTimers(): number {
    return this.pending.filter((entry) => !entry.cancelled).length;
  }
}
