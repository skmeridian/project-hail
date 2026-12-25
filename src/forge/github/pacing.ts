import type { Clock } from "../../core/types.js";
import { RateLimited } from "../types.js";
import type { ForgeIdentity } from "../types.js";

/**
 * Paces writes so the adapter stays inside GitHub's secondary rate limits.
 *
 * GitHub asks integrations to make requests serially, to wait at least one
 * second between requests that change something, and after a secondary rate
 * limit to stay away for the stated time or at least a minute. The pacer
 * applies those three rules per identity, because the limits are per account.
 */
export interface WritePacer {
  /**
   * Runs `write` after every earlier write of the same identity has finished
   * and the minimum spacing has passed. While the identity is backing off it
   * does not wait: it throws `RateLimited` at once, so the job is re-queued
   * past the reset instead of holding a worker.
   */
  run<T>(identity: ForgeIdentity | undefined, write: () => Promise<T>): Promise<T>;
}

/** Configuration of {@link createWritePacer}. */
export interface WritePacerOptions {
  readonly clock: Pick<Clock, "now" | "sleep">;
  /** Minimum time between the end of one write and the start of the next. Default one second. */
  readonly minIntervalMs?: number;
  /** Shortest back-off after a secondary rate limit, whatever reset GitHub stated. Default one minute. */
  readonly minBackoffMs?: number;
}

interface Lane {
  tail: Promise<unknown>;
  lastWriteAt: number;
  backoffUntil: number;
}

/**
 * Builds an in-process pacer. Its state is a courtesy to the forge, not a
 * record: losing it (a restart, another worker) costs at most an early
 * request that GitHub answers with a rate limit, which is handled anyway.
 */
export function createWritePacer(options: WritePacerOptions): WritePacer {
  const { clock } = options;
  const minInterval = options.minIntervalMs ?? 1000;
  const minBackoff = options.minBackoffMs ?? 60_000;
  const lanes = new Map<string, Lane>();

  const laneFor = (identity: ForgeIdentity | undefined): Lane => {
    const key = identity ?? "bot";
    let lane = lanes.get(key);
    if (lane === undefined) {
      lane = { tail: Promise.resolve(), lastWriteAt: Number.NEGATIVE_INFINITY, backoffUntil: 0 };
      lanes.set(key, lane);
    }
    return lane;
  };

  async function paced<T>(lane: Lane, write: () => Promise<T>): Promise<T> {
    const now = clock.now().getTime();
    if (now < lane.backoffUntil) {
      throw new RateLimited(
        "writes are paused after a secondary rate limit",
        "secondary",
        new Date(lane.backoffUntil),
      );
    }
    const wait = lane.lastWriteAt + minInterval - now;
    if (wait > 0) await clock.sleep(wait);
    try {
      return await write();
    } catch (err) {
      if (err instanceof RateLimited && err.scope === "secondary") {
        lane.backoffUntil = Math.max(err.resetAt.getTime(), clock.now().getTime() + minBackoff);
      }
      throw err;
    } finally {
      lane.lastWriteAt = clock.now().getTime();
    }
  }

  return {
    run<T>(identity: ForgeIdentity | undefined, write: () => Promise<T>): Promise<T> {
      const lane = laneFor(identity);
      const result = lane.tail.then(() => paced(lane, write));
      // The chain must survive a failed write; the caller still sees the failure.
      lane.tail = result.catch(() => undefined);
      return result;
    },
  };
}

/** A pacer that does not pace, for callers that pace elsewhere (a transport decorator) and for tests. */
export const UNPACED: WritePacer = {
  run: (_identity, write) => write(),
};
