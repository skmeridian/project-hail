import type { Clock } from "../core/types.js";
import type { HttpRequest, HttpResponse, HttpTransport } from "./types.js";

/** Options for {@link withWriteThrottle}. */
export interface WriteThrottleOptions {
  readonly clock: Clock;
  /** Minimum time between the end of one write and the start of the next. Zero only serialises. */
  readonly minSpacingMs: number;
  /**
   * Which requests count as writes. Defaults to every method but `GET`.
   * An adapter overrides it when a read travels as a `POST` (a query API).
   */
  readonly isWrite?: (request: HttpRequest) => boolean;
}

/**
 * Wraps a transport so the writes of one identity go to the forge one at a
 * time, in the order they were asked for, with a minimum pause between them. Forges apply burst
 * limits to content-creating requests; pacing them is cheaper than being
 * limited. Reads pass straight through.
 *
 * A failed write does not block the ones behind it, and a write whose signal
 * is aborted while it waits is rejected without being sent.
 */
export function withWriteThrottle(
  inner: HttpTransport,
  options: WriteThrottleOptions,
): HttpTransport {
  const isWrite = options.isWrite ?? ((request: HttpRequest) => request.method !== "GET");
  const spacing = Math.max(0, options.minSpacingMs);
  // One queue per identity: a forge's burst limits apply per account.
  const lanes = new Map<string, { tail: Promise<void>; lastEnd: number | null }>();

  const send = async (
    lane: { lastEnd: number | null },
    request: HttpRequest,
  ): Promise<HttpResponse> => {
    if (lane.lastEnd !== null) {
      const wait = lane.lastEnd + spacing - options.clock.now().getTime();
      if (wait > 0) await options.clock.sleep(wait, request.signal);
    }
    request.signal?.throwIfAborted();
    try {
      return await inner.request(request);
    } finally {
      lane.lastEnd = options.clock.now().getTime();
    }
  };

  return {
    request(request) {
      if (!isWrite(request)) return inner.request(request);
      const key = request.identity ?? "bot";
      let lane = lanes.get(key);
      if (lane === undefined) {
        lane = { tail: Promise.resolve(), lastEnd: null };
        lanes.set(key, lane);
      }
      const current = lane;
      const result = current.tail.then(() => send(current, request));
      current.tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}
