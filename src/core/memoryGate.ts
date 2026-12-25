import { availableMemory, constrainedMemory } from "node:process";
import { totalmem } from "node:os";

/** One reading of the host's memory, in bytes. */
export interface MemorySample {
  /** Memory the process could still obtain without swapping. */
  readonly availableBytes: number;
  /** The limit that applies to the process: the container limit when there is one, else physical memory. */
  readonly totalBytes: number;
}

/** Reads memory. The only IO of the memory gate; tests pass a fixed sample. */
export interface MemoryProbe {
  sample(): MemorySample;
}

/** Thresholds below which the worker stops taking on more concurrent work. */
export interface MemoryGatePolicy {
  /** Hold further claims while less than this many bytes are available. Zero disables the check. */
  readonly minAvailableBytes: number;
  /** Hold further claims while less than this fraction (0 to 1) is available. Zero disables the check. */
  readonly minAvailableFraction: number;
}

/** Defaults: keep 512 MiB and 10 % of memory free before starting another concurrent job. */
export const DEFAULT_MEMORY_GATE: MemoryGatePolicy = {
  minAvailableBytes: 512 * 1024 * 1024,
  minAvailableFraction: 0.1,
};

/** Result of {@link decideMemoryGate}; `reason` is a stable code for the log. */
export type MemoryGateDecision =
  | { readonly hold: false }
  | {
      readonly hold: true;
      readonly reason: "low-available-bytes" | "low-available-fraction" | "memory-unreadable";
    };

/**
 * Decides whether the worker should hold off claiming another job. Pure.
 *
 * Invariants:
 * - An idle worker (`inFlight` 0) is never held, so low memory can slow the
 *   worker down but can never stop it for good.
 * - An unreadable sample (a non-finite or negative figure, or no usable
 *   total when the fraction check is on) HOLDS a busy worker: the gate fails
 *   closed, because "could not measure" is not evidence of free memory. The
 *   first invariant keeps that from becoming an outage: the worker still
 *   runs one job at a time until memory is readable again.
 */
export function decideMemoryGate(
  sample: MemorySample,
  inFlight: number,
  policy: MemoryGatePolicy = DEFAULT_MEMORY_GATE,
): MemoryGateDecision {
  if (inFlight <= 0) return { hold: false };
  const { availableBytes, totalBytes } = sample;
  const checksBytes = policy.minAvailableBytes > 0;
  const checksFraction = policy.minAvailableFraction > 0;
  if (!checksBytes && !checksFraction) return { hold: false };
  if (!Number.isFinite(availableBytes) || availableBytes < 0) {
    return { hold: true, reason: "memory-unreadable" };
  }
  if (checksBytes && availableBytes < policy.minAvailableBytes) {
    return { hold: true, reason: "low-available-bytes" };
  }
  if (checksFraction) {
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
      return { hold: true, reason: "memory-unreadable" };
    }
    if (availableBytes / totalBytes < policy.minAvailableFraction) {
      return { hold: true, reason: "low-available-fraction" };
    }
  }
  return { hold: false };
}

/**
 * The real probe. It asks the runtime for the memory available to this
 * process, which honours a container memory limit where the platform exposes
 * one and works the same on Linux, macOS and Windows.
 */
export function systemMemoryProbe(): MemoryProbe {
  return {
    sample(): MemorySample {
      const limit = constrainedMemory();
      const physical = totalmem();
      const totalBytes = limit > 0 && limit < physical ? limit : physical;
      return { availableBytes: availableMemory(), totalBytes };
    },
  };
}

/**
 * Binds a probe and a policy into the `(inFlight) => decision` function the
 * claim loop calls before each claim. A probe that throws holds a busy
 * worker (`memory-unreadable`) and never an idle one.
 */
export function createMemoryGate(
  probe: MemoryProbe,
  policy: MemoryGatePolicy = DEFAULT_MEMORY_GATE,
): (inFlight: number) => MemoryGateDecision {
  return (inFlight) => {
    if (inFlight <= 0) return { hold: false };
    try {
      return decideMemoryGate(probe.sample(), inFlight, policy);
    } catch {
      return { hold: true, reason: "memory-unreadable" };
    }
  };
}
