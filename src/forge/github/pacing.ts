import type { Clock } from "../../core/types.js";
import { AFTER_SECONDARY_LIMIT } from "../rateBudget.js";
import { RateLimited } from "../types.js";
import type { ForgeIdentity } from "../types.js";

/**
 * Paces writes so the adapter stays inside GitHub's secondary rate limits.
 *
 * GitHub asks integrations to make requests serially, to wait at least one
 * second between requests that change something, and after a secondary rate
 * limit to stay away for the stated time or at least a minute. The pacer
 * applies those three rules per identity, because the limits are per account.
 * It stays away longer than GitHub asks and comes back slowly
 * ({@link AFTER_SECONDARY_LIMIT}): who resumes at full pace is refused again.
 *
 * An App has a limit per installation. The pacer does not know the
 * installation, so a refusal for one slows the writes of all.
 */
export interface WritePacer {
  /**
   * Runs `write` after every earlier write of the same identity has finished
   * and the minimum spacing has passed. While the identity is backing off it
   * does not wait: it throws `RateLimited` at once, so the job is re-queued
   * past the reset instead of holding a worker.
   *
   * With `pastWritePause` the back-off does not hold the write back. Once such
   * a write was refused during a pause, the next one waits for the end that
   * this refusal stated.
   */
  run<T>(
    identity: ForgeIdentity | undefined,
    write: () => Promise<T>,
    options?: { readonly pastWritePause?: true },
  ): Promise<T>;
  /** The gap between two writes of `identity` that holds now, in milliseconds. */
  spacing(identity: ForgeIdentity | undefined): number;
}

/** Configuration of {@link createWritePacer}. */
export interface WritePacerOptions {
  readonly clock: Pick<Clock, "now" | "sleep">;
  /** Minimum time between the end of one write and the start of the next. Default one second. */
  readonly minIntervalMs?: number;
  /** Shortest back-off after a secondary rate limit. Default {@link AFTER_SECONDARY_LIMIT}. */
  readonly minBackoffMs?: number;
  /**
   * When the last pause of writes that anybody met ends or ended, in epoch
   * milliseconds. After it the wider gap holds here too. The pause itself is
   * the transport's to keep.
   */
  readonly lastPauseEnd?: () => number;
}

interface Lane {
  tail: Promise<unknown>;
  lastWriteAt: number;
  backoffUntil: number;
  /** Until when also a write that need not wait for the back-off is held. */
  heldUntil: number;
}

/**
 * Builds an in-process pacer. Its state is a courtesy to the forge, not a
 * record: losing it (a restart, another worker) costs at most an early
 * request that GitHub answers with a rate limit, which is handled anyway.
 */
export function createWritePacer(options: WritePacerOptions): WritePacer {
  const { clock } = options;
  const minInterval = options.minIntervalMs ?? 1000;
  const minBackoff = options.minBackoffMs ?? AFTER_SECONDARY_LIMIT.pauseMs;
  const lanes = new Map<string, Lane>();

  const laneFor = (identity: ForgeIdentity | undefined): Lane => {
    const key = identity ?? "bot";
    let lane = lanes.get(key);
    if (lane === undefined) {
      lane = {
        ...{ tail: Promise.resolve(), lastWriteAt: -Infinity },
        ...{ backoffUntil: -Infinity, heldUntil: -Infinity },
      };
      lanes.set(key, lane);
    }
    return lane;
  };

  /** When the last known pause of the writes in `lane` ends or ended. */
  const pauseEndOf = (lane: Lane): number =>
    Math.max(lane.backoffUntil, options.lastPauseEnd?.() ?? -Infinity);

  const gapOf = (lane: Lane, now: number): number =>
    now < pauseEndOf(lane) + AFTER_SECONDARY_LIMIT.slowMs
      ? minInterval * AFTER_SECONDARY_LIMIT.slowFactor
      : minInterval;

  async function paced<T>(lane: Lane, write: () => Promise<T>, past: boolean): Promise<T> {
    const now = clock.now().getTime();
    const until = past ? lane.heldUntil : lane.backoffUntil;
    if (now < until) {
      throw new RateLimited(
        "writes are paused after a secondary rate limit",
        "secondary",
        new Date(until),
      );
    }
    const pauseEnd = pauseEndOf(lane);
    const wait = lane.lastWriteAt + gapOf(lane, now) - now;
    if (wait > 0) await clock.sleep(wait);
    try {
      return await write();
    } catch (err) {
      if (err instanceof RateLimited && err.scope === "secondary") {
        if (past && now < pauseEnd) lane.heldUntil = err.resetAt.getTime();
        lane.backoffUntil = Math.max(err.resetAt.getTime(), clock.now().getTime() + minBackoff);
      }
      throw err;
    } finally {
      lane.lastWriteAt = clock.now().getTime();
    }
  }

  return {
    spacing: (identity) => gapOf(laneFor(identity), clock.now().getTime()),
    run<T>(
      identity: ForgeIdentity | undefined,
      write: () => Promise<T>,
      { pastWritePause }: { readonly pastWritePause?: true } = {},
    ): Promise<T> {
      const lane = laneFor(identity);
      const result = lane.tail.then(() => paced(lane, write, pastWritePause === true));
      // The chain must survive a failed write; the caller still sees the failure.
      lane.tail = result.catch(() => undefined);
      return result;
    },
  };
}

/** A pacer that does not pace, for callers that pace elsewhere (a transport decorator) and for tests. */
export const UNPACED: WritePacer = {
  run: (_identity, write) => write(),
  spacing: () => 0,
};
