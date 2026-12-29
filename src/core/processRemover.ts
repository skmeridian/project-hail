/**
 * Removing a tracked process without ever killing the wrong one.
 *
 * A process id is reused by the operating system, so a ledger row that says
 * "pid 4242" proves nothing on its own. A process is killed only when its
 * identity is confirmed: its generation (start time) matches the one that
 * was recorded, or it carries the marker its creator stamped on it.
 */
import type { ResourceRecord } from "./resources.js";
import type { RemoveOutcome, ResourceRemover } from "./resourceTracking.js";

/** A live process as the operating system reports it. */
export interface ProcessIdentity {
  readonly pid: number;
  /** A value that differs between two processes that had the same pid: the start time. */
  readonly generation: string;
}

/**
 * The process operations the remover needs, implemented by the process host
 * (tree kill differs per operating system and is never a bare `kill`).
 */
export interface ProcessControl {
  /** The identity of a live process, or null when no process has that pid. Rejects when that could not be read. */
  inspect(pid: number): Promise<ProcessIdentity | null>;
  /** Live processes stamped with `marker` (an environment tag, a working directory). Rejects when they could not be listed. */
  findByMarker(
    marker: string,
    directories?: readonly string[],
  ): Promise<readonly ProcessIdentity[]>;
  /** Kills the process and everything it started. Resolves in a bounded time, also when it fails. */
  killTree(pid: number): Promise<void>;
  /**
   * Ends processes of another user that carry `marker`, which this user cannot
   * signal. Absent when every child runs as this user. A missing method is not
   * a failure.
   */
  reapMarker?(marker: string, directories?: readonly string[]): Promise<void>;
}

/** The note of a ledger row that names the process that started this one: the worker. */
export function starterNote({ pid, generation }: ProcessIdentity): Record<string, unknown> {
  return { starter: { pid, generation } };
}

/**
 * True when the worker that started this process still runs on this host. Its
 * claim may be over all the same: a database that did not answer for a while
 * ends a claim and no worker. Such a worker notices at its next heartbeat and
 * stops its agent itself, so nobody else has to.
 *
 * A row without the note proves nothing: false. A caller must not wait for
 * the worker past the row's expiry: one that hangs must not keep its agent
 * for ever.
 *
 * @throws when the process list cannot be read.
 */
export async function starterLives(
  control: Pick<ProcessControl, "inspect">,
  { meta }: Pick<ResourceRecord, "meta">,
): Promise<boolean> {
  const starter = meta["starter"];
  if (typeof starter !== "object" || starter === null) return false;
  if (!("pid" in starter) || !("generation" in starter)) return false;
  const { pid, generation } = starter;
  if (typeof pid !== "number" || typeof generation !== "string") return false;
  return (await control.inspect(pid))?.generation === generation;
}

const STILL_RUNNING = "the process is still running after it was killed";

/**
 * Builds the remover for `process` rows.
 *
 * - Recorded pid and generation: kill only if the live process has that
 *   generation. A different generation means the pid was reused; our process
 *   is gone and the stranger is left alone.
 * - An intent that never got a pid (its creator died right after the spawn):
 *   find the child by its marker and kill it.
 * - A pid with neither generation nor marker cannot be verified and is never
 *   killed on the ledger's word alone.
 * - A pid that is already gone, while the row still has a marker, is searched
 *   for by that marker. The recorded pid of a `run_as` child is `sudo`, and
 *   the agent tree can outlive it. Two rows never share a marker, so one
 *   worker's pass does not end the other's job.
 * - A row counts as removed only when the process is gone afterwards. One that
 *   is still running is reported as a failure, so the row stays and the next
 *   pass tries again. When it could not be confirmed, the remover rejects,
 *   which the janitor records in the same way.
 */
export function processRemover(control: ProcessControl): ResourceRemover {
  /** Kills one confirmed process and looks again. True when it is gone; rejects when it could not look. */
  const kill = async ({ pid, generation }: ProcessIdentity): Promise<boolean> => {
    await control.killTree(pid);
    return (await control.inspect(pid))?.generation !== generation;
  };
  const directoriesOf = (resource: ResourceRecord): readonly string[] => {
    const value = resource.meta?.["directories"];
    if (!Array.isArray(value)) return [];
    const directories: string[] = [];
    for (const one of value as unknown[]) {
      if (typeof one === "string" && one.startsWith("/")) directories.push(one);
    }
    return directories;
  };
  const killMarked = async (
    marker: string,
    note: string,
    directories: readonly string[] = [],
  ): Promise<RemoveOutcome> => {
    const found = await control.findByMarker(marker, directories);
    let left = 0;
    for (const identity of found) if (!(await kill(identity))) left += 1;
    if (left > 0) return { removed: false, error: STILL_RUNNING };
    return { removed: true, note: found.length === 0 ? "no such process" : note };
  };
  const reap = async (
    marker: string | undefined,
    directories: readonly string[],
  ): Promise<void> => {
    if (marker === undefined || control.reapMarker === undefined) return;
    await control.reapMarker(marker, directories);
    const left = await control.findByMarker(marker, directories);
    if (left.length !== 0) {
      await control.reapMarker(marker, directories);
      if ((await control.findByMarker(marker, directories)).length !== 0) {
        throw new Error(STILL_RUNNING);
      }
    }
  };
  return async (resource) => {
    const directories = directoriesOf(resource);
    await reap(resource.marker, directories);
    if (resource.locator === "") {
      if (resource.marker === undefined) return { removed: true, note: "nothing to find" };
      return killMarked(resource.marker, "found by marker and killed", directories);
    }
    const pid = Number(resource.locator);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return { removed: false, error: "process locator is not a process id" };
    }
    if (resource.generation === undefined) {
      if (resource.marker !== undefined)
        return killMarked(resource.marker, "killed by marker", directories);
      return { removed: true, note: "left alone: no generation to verify the process by" };
    }
    const live = await control.inspect(pid);
    if (live === null) {
      if (resource.marker !== undefined) {
        return killMarked(resource.marker, "recorded process is gone", directories);
      }
      return { removed: true, note: "no such process" };
    }
    if (live.generation !== resource.generation) {
      return { removed: true, note: "left alone: the process id was reused by another process" };
    }
    return (await kill(live))
      ? { removed: true, note: "killed" }
      : { removed: false, error: STILL_RUNNING };
  };
}
