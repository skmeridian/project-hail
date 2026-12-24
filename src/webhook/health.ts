import type { Clock, Logger, TimerHandle } from "../core/types.js";
import { jsonResponse } from "./respond.js";
import type { WebhookResponse } from "./types.js";

/** What the last background probe of the database found. `unknown` until the first probe settles. */
export type DatabaseState = "unknown" | "up" | "down";

/** The remembered result of the background probe. Read from memory; reading it never does IO. */
export interface HealthSnapshot {
  readonly database: DatabaseState;
  /** When the last probe settled, or null before the first one. */
  readonly checkedAt: Date | null;
}

/**
 * One cheap round trip that proves the database answers (for example
 * `select 1`). It must not measure queue depth or anything whose cost grows
 * with load. Rejects when the database is unreachable; honours the signal.
 */
export type HealthProbe = (signal: AbortSignal) => Promise<void>;

/** What the monitor is built from. */
export interface HealthMonitorDeps {
  readonly probe: HealthProbe;
  readonly clock: Clock;
  readonly log: Logger;
  /** Pause between the end of one probe and the start of the next. */
  readonly intervalMs: number;
  /** A probe that has not settled after this long counts as down and is aborted. */
  readonly timeoutMs: number;
}

/**
 * Probes the database in the background so health endpoints answer from
 * memory. The remembered state is a cache for a load balancer, never an input
 * to a decision: ingest still calls the store and reports what happens.
 */
export interface HealthMonitor {
  /** Starts probing. A second call while running does nothing. */
  start(): void;
  /** Stops probing, aborts a probe in flight and leaves no timer behind. */
  stop(): void;
  snapshot(): HealthSnapshot;
}

/**
 * Creates the background probe loop. One probe runs at a time; the next is
 * scheduled only after the previous one settled or timed out, so a slow
 * database is never hit by overlapping probes. State changes are logged once
 * per change (`health.database.up`, `health.database.down`), not per probe.
 */
export function createHealthMonitor(deps: HealthMonitorDeps): HealthMonitor {
  let database: DatabaseState = "unknown";
  let checkedAt: Date | null = null;
  let running = false;
  let generation = 0;
  let next: TimerHandle | undefined;
  let cancelCurrent: (() => void) | undefined;

  const record = (state: "up" | "down"): void => {
    if (state !== database) deps.log.event(`health.database.${state}`);
    database = state;
    checkedAt = deps.clock.now();
  };

  const probeOnce = (): void => {
    const mine = generation;
    const abort = new AbortController();
    let settled = false;
    const settle = (state: "up" | "down"): void => {
      if (settled || mine !== generation) return;
      settled = true;
      deadline.cancel();
      cancelCurrent = undefined;
      record(state);
      next = deps.clock.setTimer(probeOnce, deps.intervalMs);
    };
    const deadline = deps.clock.setTimer(() => {
      settle("down");
      abort.abort();
    }, deps.timeoutMs);
    cancelCurrent = () => {
      deadline.cancel();
      abort.abort();
    };
    Promise.resolve()
      .then(() => deps.probe(abort.signal))
      .then(
        () => {
          settle("up");
        },
        () => {
          settle("down");
        },
      );
  };

  return {
    start() {
      if (running) return;
      running = true;
      probeOnce();
    },
    stop() {
      running = false;
      generation += 1;
      next?.cancel();
      next = undefined;
      cancelCurrent?.();
      cancelCurrent = undefined;
    },
    snapshot: () => ({ database, checkedAt }),
  };
}

/**
 * The liveness answer: the process is up and serving. Always 200, because a
 * database outage is not cured by restarting ingest; the database state is
 * reported for humans. Pure.
 */
export function healthResponse(snapshot: HealthSnapshot): WebhookResponse {
  return jsonResponse(200, {
    status: "ok",
    database: snapshot.database,
    checkedAt: snapshot.checkedAt === null ? null : snapshot.checkedAt.toISOString(),
  });
}

/**
 * The readiness answer: 200 only when the last probe reached the database and
 * the server is not shutting down. Anything else, including "not probed yet",
 * is 503 so traffic is not routed to an instance that cannot record a
 * delivery. Pure.
 */
export function readyResponse(snapshot: HealthSnapshot, draining: boolean): WebhookResponse {
  if (draining) return jsonResponse(503, { status: "unavailable", reason: "draining" });
  if (snapshot.database === "up") return jsonResponse(200, { status: "ready" });
  const reason = snapshot.database === "down" ? "database_down" : "starting";
  return jsonResponse(503, { status: "unavailable", reason });
}
