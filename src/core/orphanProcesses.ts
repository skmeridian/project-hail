/**
 * Ending the processes a dead worker left on this host.
 *
 * An agent is a process of its own and outlives a worker that is killed. It
 * then spends tokens for nothing and can still write into its workspace. The
 * cleaning pass ends it too, but that pass measures directories and is rare;
 * this one reads a few rows and can run every minute.
 *
 * A process is ended only when both of these are proven:
 *
 * 1. **It is ours.** The ledger row was written on this host, and the live
 *    process with that id has the start time that was recorded, or carries
 *    the random marker its creator stamped on it (`processRemover`). An id
 *    that the system gave to another process since has another start time.
 * 2. **Nobody waits for it any more.** Its run or job is over by the
 *    database's own rules (a lease that ran out, a job that was taken back)
 *    and the worker that started it is not seen running on this host, or the
 *    worker that holds the claim is gone from this host.
 *
 * "The worker is gone" is what makes a restart end the agent at once and not
 * a lease later. It counts only when the agent itself was found on this host
 * with its recorded start time: then this process sees the same process table
 * as the worker did, and no process with the worker's id in it means that the
 * worker ended. Two containers with one host name do not see each other's
 * processes, so there neither is found and the lease decides.
 */
import type { LostRunMarker, LeaseReader } from "./janitorRun.js";
import type { ProcessControl } from "./processRemover.js";
import { processRemover, starterLives } from "./processRemover.js";
import { releaseResource } from "./resourceTracking.js";
import type { OwnerRef, ResourceRecord, ResourceStore } from "./resources.js";
import { LEASED_OWNER_KINDS, ownerKey } from "./resources.js";
import type { CleanupLog } from "./resourceTracking.js";
import { pidOfWorkerId } from "./worker.js";

/** Who holds the claims behind leased owners. */
export interface ClaimReader extends LeaseReader {
  /**
   * The worker id behind each live owner, by {@link ownerKey}. An owner that
   * no claimed job stands behind is left out. Rejects when it could not be read.
   */
  workersOf(owners: readonly OwnerRef[]): Promise<ReadonlyMap<string, string>>;
}

/** What {@link endOrphanProcesses} stands on. */
export interface OrphanDeps {
  readonly host: string;
  readonly store: ResourceStore;
  readonly leases: ClaimReader;
  readonly runs: LostRunMarker & {
    /** Ends one run as lost, unless it has ended already. */
    endLost(runId: string): Promise<void>;
  };
  readonly control: ProcessControl;
  readonly now: () => Date;
  /** A run whose worker was silent this long is lost (`jobs.lease`). */
  readonly runLostAfterMs: number;
  /** How old a row must be before it may be judged by its owner's lease. */
  readonly graceMs: number;
  readonly log?: CleanupLog;
}

/** How many processes were ended, and how many could not be. */
export interface OrphanReport {
  readonly ended: number;
  readonly failed: number;
}

/**
 * True when the worker that started this process is proven to be gone from
 * this host. Every doubt is a no: an id that cannot be read, a worker on
 * another host, a process that is not found or is not the recorded one.
 */
async function workerIsGone(
  { host, control }: Pick<OrphanDeps, "host" | "control">,
  row: ResourceRecord,
  workerId: string | undefined,
): Promise<boolean> {
  const workerPid = workerId === undefined ? null : pidOfWorkerId(workerId, host);
  if (workerPid === null || row.generation === undefined) return false;
  try {
    if ((await control.inspect(workerPid)) !== null) return false;
    return (await control.inspect(Number(row.locator)))?.generation === row.generation;
  } catch {
    return false;
  }
}

/**
 * Ends the processes on this host that nobody waits for, and marks their runs
 * as lost.
 *
 * Invariants:
 * - The run is marked before its process is ended, so a crash in between
 *   leaves a process that the next pass ends, and never a run that looks alive.
 * - Leases that cannot be read condemn nothing.
 * - Several passes may run at once: each row is taken by compare-and-set.
 * - Files are left to the cleaning pass, which removes nothing a live process
 *   may still write to.
 *
 * @throws when the ledger, the runs or the leases cannot be read.
 */
export async function endOrphanProcesses(deps: OrphanDeps): Promise<OrphanReport> {
  const { host, store, leases, runs, control, log } = deps;
  const rows = (await store.list({ host, kinds: ["process"] })).filter(
    ({ state, owner }) => state === "active" && LEASED_OWNER_KINDS.has(owner.kind),
  );
  if (rows.length === 0) return { ended: 0, failed: 0 };
  await runs.markLost(Math.ceil(deps.runLostAfterMs / 1000));
  const owners = rows.map(({ owner }) => owner);
  const live = new Set((await leases.liveOwners(owners)).map(ownerKey));
  const workers = await leases.workersOf(owners);

  let ended = 0;
  let failed = 0;
  for (const row of rows) {
    const key = ownerKey(row.owner);
    let reason = "owner-gone";
    if (live.has(key)) {
      if (!(await workerIsGone(deps, row, workers.get(key)))) continue;
      reason = "worker-gone";
      if (row.owner.kind === "run") await runs.endLost(row.owner.id);
    } else {
      if (deps.now().getTime() - row.createdAt.getTime() < deps.graceMs) continue;
      // A process list that cannot be read proves nothing, and nothing could be ended by it.
      if (await starterLives(control, row).catch(() => true)) {
        if (deps.now() < row.expiresAt) continue;
        // The word the cleaning pass has for it. Not a crash: the worker hangs, or the machine slept.
        reason = "expired";
      }
    }
    const result = await releaseResource(
      { store, removers: { process: processRemover(control) }, ...(log ? { log } : {}) },
      row.id,
      { ifVersion: row.version },
    );
    if (result.status === "skipped") continue;
    if (result.status === "released") ended += 1;
    else failed += 1;
    log?.event("process.orphan", {
      pid: row.locator,
      owner: key,
      reason,
      status: result.status,
      ...(result.status === "failed" ? { error: result.error } : {}),
    });
  }
  return { ended, failed };
}
