import { randomUUID } from "node:crypto";

import type { Logger, ResourceOwner, TwoPhaseResourceTracker } from "../../core/types.js";
import type { ProcessHost, SpawnSpec, SpawnedProcess } from "../types.js";

/** Dependencies of {@link withTrackedProcess}. */
export interface TrackedSpawnDeps {
  readonly host: ProcessHost;
  readonly ledger: TwoPhaseResourceTracker;
  /** This host's name, as the ledger records it. A process is only ever killed from its own host. */
  readonly hostName: string;
  readonly log?: Logger;
  /** Epoch milliseconds; the default is the system clock. Used for the process generation. */
  readonly now?: () => number;
}

/** Ownership and expiry of the ledger row. */
export interface TrackedSpawnOptions {
  readonly owner: ResourceOwner;
  /** When the janitor may remove the process whatever its owner's state. */
  readonly expiresAt?: Date;
}

/**
 * The variable that carries the run's ledger marker into the child and, by
 * inheritance, into everything the child starts. If the host dies between
 * the spawn and attaching the pid, the marker is how the child is found.
 */
export const RUN_MARKER_ENV = "HAIL_RUN_MARKER";

/**
 * The generation recorded with a pid: when the process was started, in epoch
 * milliseconds. A pid is reused over time; a pid and its start time are not.
 */
export function processGeneration(startedAtMs: number): string {
  return String(Math.trunc(startedAtMs));
}

/** Reads a generation back, or null when it is not a start time. */
export function startOfGeneration(generation: string | undefined): number | null {
  return generation !== undefined && /^\d{1,16}$/u.test(generation) ? Number(generation) : null;
}

/** The locator of a running process: its root pid in decimal. */
export function processLocator(pid: number): string {
  return String(pid);
}

/**
 * Reads a process locator back. Returns null for an empty (not yet attached)
 * locator or anything that is not a plain positive pid, so a damaged row can
 * never be turned into a signal for the wrong process.
 */
export function pidOfLocator(locator: string): number | null {
  if (!/^[1-9]\d{0,9}$/u.test(locator)) return null;
  const pid = Number(locator);
  return pid > 1 ? pid : null;
}

/**
 * The only way to start a child process: register before create, release in
 * `finally`.
 *
 * The intent is recorded BEFORE the spawn, with a fresh marker that is also
 * stamped on the child's environment; the pid and its generation are attached
 * right after. A crash at any point therefore leaves a row the janitor can
 * act on, and if recording the intent fails, nothing is started. Whatever
 * `use` does (returns, throws, is aborted), the whole process tree is gone
 * and awaited before the row is released and before this function settles,
 * so no caller can leak a process by forgetting to kill it.
 */
export async function withTrackedProcess<T>(
  deps: TrackedSpawnDeps,
  spec: SpawnSpec,
  options: TrackedSpawnOptions,
  use: (child: SpawnedProcess) => Promise<T>,
): Promise<T> {
  const marker = randomUUID();
  const record = await deps.ledger.registerIntent({
    kind: "process",
    host: deps.hostName,
    owner: options.owner,
    marker,
    ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
  });
  let child: SpawnedProcess | undefined;
  let gone = false;
  try {
    const startedAtMs = (deps.now ?? Date.now)();
    child = deps.host.spawn({ ...spec, env: { ...spec.env, [RUN_MARKER_ENV]: marker } });
    if (child.pid !== undefined) {
      await deps.ledger.attach(
        record.id,
        processLocator(child.pid),
        processGeneration(startedAtMs),
      );
    }
    return await use(child);
  } finally {
    if (child === undefined) {
      gone = true;
    } else {
      try {
        await child.kill();
        await child.exited;
        gone = true;
      } catch (error) {
        deps.log?.event("process.kill-failed", { resource: record.id, error: String(error) });
      }
    }
    // A row is released only for a tree known to be gone; otherwise the janitor keeps it in sight.
    if (gone) {
      try {
        await deps.ledger.release(record.id);
      } catch (error) {
        deps.log?.event("process.release-failed", { resource: record.id, error: String(error) });
      }
    }
  }
}
