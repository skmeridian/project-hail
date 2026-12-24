import { randomUUID } from "node:crypto";

import type { Logger, ResourceOwner, ResourceTracker } from "../../core/types.js";
import type { ProcessHost, SpawnSpec, SpawnedProcess } from "../types.js";

/**
 * The ledger as the process host needs it: the core tracker, plus the ability
 * to replace a locator, because a process id exists only after the spawn. The
 * full resource store satisfies this structurally.
 */
export interface ProcessLedger extends ResourceTracker {
  /** Replaces the locator of an active row. Resolves false when the row can no longer change. */
  setLocator(resourceId: string, locator: string): Promise<boolean>;
}

/** Dependencies of {@link withTrackedProcess}. */
export interface TrackedSpawnDeps {
  readonly host: ProcessHost;
  readonly ledger: ProcessLedger;
  /** This host's name, as the ledger records it. A process is only ever killed from its own host. */
  readonly hostName: string;
  readonly log?: Logger;
}

/** Ownership and expiry of the ledger row. */
export interface TrackedSpawnOptions {
  readonly owner: ResourceOwner;
  /** When the janitor may remove the process whatever its owner's state. */
  readonly expiresAt?: Date;
}

const PENDING_PREFIX = "pending:";

/** The locator a process row carries between registration and spawn. Unique, and never a pid. */
export function pendingProcessLocator(): string {
  return `${PENDING_PREFIX}${randomUUID()}`;
}

/** The locator of a running process: its root pid in decimal. */
export function processLocator(pid: number): string {
  return String(pid);
}

/**
 * Reads a process locator back. Returns null for a pending locator or
 * anything that is not a plain positive pid, so a damaged row can never be
 * turned into a signal for the wrong process.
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
 * The ledger row is written BEFORE the spawn, so a crash at any later point
 * leaves a row the janitor can act on; if registering fails, nothing is
 * started. Whatever `use` does (returns, throws, is aborted), the whole
 * process tree is gone and awaited before the row is released and before this
 * function settles, so no caller can leak a process by forgetting to kill it.
 */
export async function withTrackedProcess<T>(
  deps: TrackedSpawnDeps,
  spec: SpawnSpec,
  options: TrackedSpawnOptions,
  use: (child: SpawnedProcess) => Promise<T>,
): Promise<T> {
  const record = await deps.ledger.register({
    kind: "process",
    locator: pendingProcessLocator(),
    host: deps.hostName,
    owner: options.owner,
    ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
  });
  let child: SpawnedProcess | undefined;
  let gone = false;
  try {
    child = deps.host.spawn(spec);
    if (child.pid !== undefined) await deps.ledger.setLocator(record.id, processLocator(child.pid));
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
