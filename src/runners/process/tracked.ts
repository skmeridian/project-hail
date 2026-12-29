import { randomUUID } from "node:crypto";

import type { Logger, ResourceOwner, TwoPhaseResourceTracker } from "../../core/types.js";
import { starterNote } from "../../core/processRemover.js";
import type { ProcessHost, SpawnSpec, SpawnedProcess } from "../types.js";
import { RUN_MARKER_ENV } from "./marker.js";

export { RUN_MARKER_ENV };

/** Dependencies of {@link withTrackedProcess}. */
export interface TrackedSpawnDeps {
  readonly host: ProcessHost;
  readonly ledger: TwoPhaseResourceTracker;
  /** This host's name, as the ledger records it. A process is only ever killed from its own host. */
  readonly hostName: string;
  readonly log?: Logger;
  /**
   * Reads a live process's generation (its start time, as the operating
   * system reports it). This must be the same reader the janitor's process
   * remover uses, because the two values are compared for equality.
   */
  readonly inspect?: (pid: number) => Promise<{ readonly generation: string } | null>;
  /** Epoch milliseconds; the default is the system clock. Used only when there is no `inspect`. */
  readonly now?: () => number;
  /**
   * Called before {@link withTrackedProcess} settles, however it settles, when
   * a part of the process tree may still be alive: whoever owns the
   * directories it was given must not remove or reuse them.
   */
  readonly onLeft?: () => void;
}

/** Ownership and expiry of the ledger row. */
export interface TrackedSpawnOptions {
  readonly owner: ResourceOwner;
  /** When the janitor may remove the process whatever its owner's state. */
  readonly expiresAt?: Date;
  /** The ledger's row of the directory it runs in, which must outlive it. */
  readonly dependsOn?: string;
}

/**
 * A generation from the host's own clock, for a host without an operating
 * system reader. A pid is reused over time; a pid and its start time are not.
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
 * stamped on the child's environment; the pid and its generation (the start
 * time the operating system reports) are attached right after. A crash at any point therefore leaves a row the janitor can
 * act on, and if recording the intent fails, nothing is started. Whatever
 * `use` does (returns, throws, is aborted), the whole process tree is gone
 * and awaited before the row is released and before this function settles,
 * so no caller can leak a process by forgetting to kill it. A tree that could
 * not be ended keeps its row, and `onLeft` is called.
 */
export async function withTrackedProcess<T>(
  deps: TrackedSpawnDeps,
  spec: SpawnSpec,
  options: TrackedSpawnOptions,
  use: (child: SpawnedProcess) => Promise<T>,
): Promise<T> {
  const marker = randomUUID();
  // Who starts it. While that process lives, it ends the child itself (`starterLives`).
  const starter = await deps.inspect?.(process.pid).catch(() => null);
  const meta = {
    ...(starter ? starterNote({ ...starter, pid: process.pid }) : {}),
    ...(spec.runAs === undefined ? {} : { runAs: spec.runAs.user }),
    ...(spec.runAs === undefined ? {} : { directories: [spec.cwd, ...(spec.ownDirs ?? [])] }),
  };
  const record = await deps.ledger.registerIntent({
    kind: "process",
    host: deps.hostName,
    owner: options.owner,
    marker,
    ...(Object.keys(meta).length === 0 ? {} : { meta }),
    ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
    ...(options.dependsOn === undefined ? {} : { dependsOn: options.dependsOn }),
  });
  let child: SpawnedProcess | undefined;
  let gone = false;
  try {
    const startedAtMs = (deps.now ?? Date.now)();
    child = deps.host.spawn({ ...spec, env: { ...spec.env, [RUN_MARKER_ENV]: marker } });
    if (child.pid !== undefined) {
      const generation =
        deps.inspect === undefined
          ? processGeneration(startedAtMs)
          : await deps
              .inspect(child.pid)
              .then((identity) => identity?.generation)
              .catch(() => undefined);
      // Without a readable generation the pid could not be verified later, so it is not
      // recorded at all: the row keeps its marker, and the marker is how the child is found.
      if (generation !== undefined) {
        await deps.ledger.attach(record.id, processLocator(child.pid), generation);
      }
    }
    return await use(child);
  } finally {
    if (child === undefined) {
      gone = true;
    } else {
      try {
        await child.kill();
        gone = (await child.exited).killFailed !== true;
        if (!gone) {
          const error = "still running after every attempt to kill it";
          deps.log?.event("process.kill-failed", { resource: record.id, error });
        }
      } catch (error) {
        deps.log?.event("process.kill-failed", { resource: record.id, error: String(error) });
      }
    }
    if (!gone) deps.onLeft?.();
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
