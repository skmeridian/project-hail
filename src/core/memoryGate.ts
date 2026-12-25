import type { LongLoad } from "./workerLoop.js";

/** One reading of the memory this process can use, in bytes. */
export interface MemorySample {
  /**
   * Memory that could still be obtained without swapping. Memory the kernel
   * only uses to cache files counts as available: it is given back on demand.
   */
  readonly availableBytes: number;
}

/** Reads memory. The only IO of the memory gate; tests pass a fixed sample. */
export interface MemoryProbe {
  sample(): MemorySample;
}

/** The threshold below which a worker stops taking on more concurrent agent jobs. */
export interface MemoryGatePolicy {
  /** Hold agent claims while less than this many bytes are available. Zero disables the check. */
  readonly minAvailableBytes: number;
}

/** Default: 2 GiB free before another agent joins one that is already running. */
export const DEFAULT_MEMORY_GATE: MemoryGatePolicy = { minAvailableBytes: 2 * 1024 ** 3 };

/** Result of {@link decideMemoryGate}; `reason` is a stable code for the log. */
export type MemoryGateDecision =
  | { readonly hold: false }
  | { readonly hold: true; readonly reason: "low-memory" | "memory-unreadable" };

/**
 * Decides whether the worker should hold off claiming another agent job. Pure.
 *
 * Invariants:
 * - A worker that runs no agent is never held, so low memory can slow agent
 *   work down but can never stop it for good.
 * - An agent that has only just started has not taken its memory yet, so each
 *   one still `starting` sets one more minimum aside. Without that, a worker
 *   would claim several agents in one second against the same free memory.
 * - An unreadable sample HOLDS: "could not measure" is not evidence of free
 *   memory. The first invariant keeps that from becoming an outage; the
 *   worker runs one agent at a time until memory is readable again.
 */
export function decideMemoryGate(
  sample: MemorySample,
  load: LongLoad,
  policy: MemoryGatePolicy = DEFAULT_MEMORY_GATE,
): MemoryGateDecision {
  if (load.running <= 0 || policy.minAvailableBytes <= 0) return { hold: false };
  const { availableBytes } = sample;
  if (!Number.isFinite(availableBytes) || availableBytes < 0) {
    return { hold: true, reason: "memory-unreadable" };
  }
  const needed = policy.minAvailableBytes * (1 + Math.max(0, load.starting));
  return availableBytes < needed ? { hold: true, reason: "low-memory" } : { hold: false };
}

/**
 * Binds a probe and a policy into the function the claim loop calls before it
 * claims another agent job. A probe that throws holds (`memory-unreadable`),
 * and never a worker that runs no agent.
 */
export function createMemoryGate(
  probe: MemoryProbe,
  policy: MemoryGatePolicy = DEFAULT_MEMORY_GATE,
): (load: LongLoad) => MemoryGateDecision {
  return (load) => {
    if (load.running <= 0) return { hold: false };
    try {
      return decideMemoryGate(probe.sample(), load, policy);
    } catch {
      return { hold: true, reason: "memory-unreadable" };
    }
  };
}
