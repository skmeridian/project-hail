import type { Clock, Logger } from "../core/types.js";
import type { GenerationCheckIn, GenerationRecord } from "./store.js";
import { pause } from "./wait.js";

/**
 * Liveness of a generation after its probe. Passing the health probe once
 * says a worker started well; it says nothing about an hour later. These
 * rules are pure: the supervisor reads a generation row and asks them.
 */

/** How long a live generation may go without a heartbeat before it is replaced: five minutes. */
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5 * 60_000;
/** How long a generation may drain before an operator is told: six hours. */
export const DEFAULT_DRAIN_DEADLINE_MS = 6 * 60 * 60_000;
/** How often a supervised worker checks in: thirty seconds. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

function usable(limitMs: number): boolean {
  return Number.isFinite(limitMs) && limitMs > 0;
}

/**
 * Milliseconds since the generation last showed it was alive: its last
 * check-in, or the moment it entered its current state when that is later
 * (a generation that just became live gets a full timeout before its first
 * heartbeat is due).
 */
export function silentForMs(
  row: Pick<GenerationRecord, "heartbeatAt" | "stateChangedAt">,
  now: Date,
): number {
  const beat = row.heartbeatAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  return now.getTime() - Math.max(beat, row.stateChangedAt.getTime());
}

/**
 * True when a live generation has stopped heartbeating.
 *
 * Invariant: only a `live` generation can be silent, and only after a whole
 * `timeoutMs` without a check-in. A limit that is not a positive finite
 * number switches the watch off rather than replacing a worker at once.
 */
export function isSilent(
  row: Pick<GenerationRecord, "state" | "heartbeatAt" | "stateChangedAt">,
  now: Date,
  timeoutMs: number = DEFAULT_HEARTBEAT_TIMEOUT_MS,
): boolean {
  return row.state === "live" && usable(timeoutMs) && silentForMs(row, now) >= timeoutMs;
}

/**
 * True when a generation has been draining for `deadlineMs` or longer. The
 * time is counted from the row's own state change, so it survives a restart
 * of the supervisor.
 */
export function drainOverdue(
  row: Pick<GenerationRecord, "state" | "stateChangedAt">,
  now: Date,
  deadlineMs: number = DEFAULT_DRAIN_DEADLINE_MS,
): boolean {
  return (
    row.state === "draining" &&
    usable(deadlineMs) &&
    now.getTime() - row.stateChangedAt.getTime() >= deadlineMs
  );
}

/** Dependencies of {@link runGenerationHeartbeat}. */
export interface HeartbeatDeps {
  readonly store: GenerationCheckIn;
  readonly generationId: string;
  readonly clock: Clock;
  readonly log: Logger;
}

/**
 * The worker's continuing heartbeat: checks in with its generation row every
 * `intervalMs` until `signal` aborts. A supervised worker runs this beside
 * its claim loop for as long as the process lives, while live and while
 * draining, so the supervisor can tell a busy worker from a wedged one.
 *
 * It runs on the worker's event loop on purpose: a worker whose loop is
 * blocked stops heartbeating, which is exactly what must be noticed. A
 * failed check-in is logged and tried again at the next interval; it never
 * throws and holds no state.
 */
export async function runGenerationHeartbeat(
  deps: HeartbeatDeps,
  signal: AbortSignal,
  intervalMs: number = DEFAULT_HEARTBEAT_INTERVAL_MS,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await deps.store.checkIn(deps.generationId);
    } catch {
      deps.log.event("generation.checkin.failed", { generation: deps.generationId });
    }
    await pause(deps.clock, intervalMs, { signal });
  }
}
