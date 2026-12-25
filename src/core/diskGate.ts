import { readDiskSpace } from "../util/diskSpace.js";
import type { DiskSpace } from "../util/diskSpace.js";
import type { AgentDiskCheck } from "./janitorRun.js";
import { JOB_KINDS, JOB_NEEDS } from "./types.js";
import type { Clock, JobKind } from "./types.js";

/** How long one answer about the disk holds, so that an idle worker does not ask at every poll. */
export const DISK_ANSWER_MS = 10_000;

/**
 * The kinds that put a checkout on this machine's disk. Removing one is not
 * among them: it is what frees the disk.
 */
export const CHECKOUT_KINDS: readonly JobKind[] = JOB_KINDS.filter(
  (kind) => JOB_NEEDS[kind].includes("workspace") && kind !== "run.cleanup-workspace",
);

/**
 * The free space of the fuller of two disks, which may be one and the same.
 * Null, "unknown", when either could not be read: the answer about one disk
 * says nothing about the other.
 */
export async function fullerDisk(
  paths: readonly [string, string],
  read: (target: string) => Promise<DiskSpace | null> = readDiskSpace,
): Promise<DiskSpace | null> {
  const [first, second] = await Promise.all([read(paths[0]), read(paths[1])]);
  if (first === null || second === null) return null;
  return second.freeBytes < first.freeBytes ? second : first;
}

/**
 * Turns the disk check into the kinds a worker must not claim now.
 *
 * Invariants:
 * - A job is left in the queue, never failed: another machine can take it,
 *   and this one does once the disk has recovered.
 * - A check that throws goes to the caller, which then claims nothing.
 */
export function createDiskGate(
  check: () => Promise<Pick<AgentDiskCheck, "accept">>,
  clock: Pick<Clock, "now">,
): () => Promise<readonly JobKind[]> {
  let known: { readonly until: number; readonly kinds: readonly JobKind[] } | undefined;
  return async () => {
    const now = clock.now().getTime();
    if (known === undefined || now >= known.until) {
      const { accept } = await check();
      known = { until: now + DISK_ANSWER_MS, kinds: accept ? [] : CHECKOUT_KINDS };
    }
    return known.kinds;
  };
}
