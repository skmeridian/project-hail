/**
 * The janitor's policy rules that are not about leases: pruning transcripts
 * and logs by age and size, evicting the git cache, sweeping untracked
 * entries, and relieving disk pressure. Pure; each rule only adds to the
 * planning state and never removes something a live lease protects.
 */
import path from "node:path";

import { isInside, isInsideOrEqual } from "../util/fsRemove.js";
import type { Planning } from "./janitorPlanning.js";
import { evictOldest, pathLocators } from "./janitorPlanning.js";
import type { PruneLimits, RootEntry, RootListing, StoreLimits } from "./janitorTypes.js";
import { ROOT_MARKER, hostSilentMs } from "./janitorTypes.js";
import type { ResourceRecord } from "./resources.js";
import { LEASED_OWNER_KINDS, PATH_KINDS, SHARED_STORE_KINDS } from "./resources.js";

/** Applies the idle limit and the quota of each shared store (git cache, dependency store). */
export function pruneStores(plan: Planning): void {
  // The dependency store is whatever shared-store row lives under a `deps` root.
  const depsRoots = plan.input.roots.filter((root) => root.role === "deps");
  const inDeps = (row: ResourceRecord): boolean =>
    row.locator !== "" && depsRoots.some((root) => isInside(root.path, row.locator));
  const stores = plan.local.filter((row) => SHARED_STORE_KINDS.has(row.kind));
  pruneStore(
    plan,
    stores.filter((row) => !inDeps(row)),
    plan.input.policy.cache,
  );
  pruneStore(plan, stores.filter(inDeps), plan.input.policy.depStore);
}

function pruneStore(plan: Planning, caches: readonly ResourceRecord[], limits: StoreLimits): void {
  if (limits.maxIdleMs !== null) {
    for (const row of caches) {
      if (plan.evictable(row) && plan.now - row.lastUsedAt.getTime() >= limits.maxIdleMs) {
        plan.selected.set(row.id, "store-idle");
      }
    }
  }
  if (limits.maxTotalBytes === null) return;
  const staying = caches.filter((row) => !plan.leaving(row.id));
  const total = staying.reduce((sum, row) => sum + (plan.bytesOf(row) ?? 0), 0);
  evictOldest(plan, staying, total - limits.maxTotalBytes, "store-quota");
}

interface Prunable {
  readonly bytes: number;
  readonly timeMs: number;
  /** False for an item that counts toward the total but must not be removed. */
  readonly removable: boolean;
  /** True for an item that only the size limits may remove. */
  readonly ageless?: boolean;
  remove(reason: "prune-age" | "prune-size" | "prune-oversize"): void;
}

/** Age first, then oldest-first until the category fits its size limit. */
function pruneCategory(now: number, items: readonly Prunable[], limits: PruneLimits): void {
  const kept: Prunable[] = [];
  for (const item of items) {
    const mayAge = item.removable && item.ageless !== true;
    if (mayAge && limits.maxAgeMs !== null && now - item.timeMs >= limits.maxAgeMs) {
      item.remove("prune-age");
    } else if (item.removable && limits.maxFileBytes !== null && item.bytes > limits.maxFileBytes) {
      item.remove("prune-oversize");
    } else {
      kept.push(item);
    }
  }
  if (limits.maxTotalBytes === null) return;
  let total = kept.reduce((sum, item) => sum + item.bytes, 0);
  for (const item of [...kept].sort((a, b) => a.timeMs - b.timeMs)) {
    if (total <= limits.maxTotalBytes) break;
    if (!item.removable) continue;
    item.remove("prune-size");
    total -= item.bytes;
  }
}

/**
 * Every path a live row of ANY host names. Workers on several hosts may share
 * one volume, and this host cannot tell a shared path from its own.
 */
function trackedPaths(plan: Planning): string[] {
  return pathLocators([...plan.local, ...plan.remote]);
}

/** A listing the janitor may delete untracked things from; warns once if not. */
export function sweepable(plan: Planning, listing: RootListing): boolean {
  if (!listing.readable) {
    plan.warn("root-unreadable", `${listing.role} root ${listing.path} could not be listed`);
    return false;
  }
  if (listing.foreign === true) {
    const detail = `${listing.role} root ${listing.path} belongs to another Hail installation; nothing in it is touched`;
    plan.warn("root-foreign", detail);
    return false;
  }
  if (!listing.managed) {
    // Nothing is left alone in a root that is empty or not made yet.
    if (listing.entries.length === 0) return false;
    plan.warn(
      "root-unmanaged",
      `${listing.role} root ${listing.path} has no ${ROOT_MARKER} marker; untracked entries are left alone`,
    );
    return false;
  }
  return true;
}

function untracked(listing: RootListing, tracked: readonly string[]): RootEntry[] {
  return listing.entries.filter(
    (entry) =>
      isInside(listing.path, entry.path) &&
      path.basename(entry.path) !== ROOT_MARKER &&
      // Not a tracked resource, not inside one, and not a directory holding one.
      !tracked.some(
        (locator) => isInsideOrEqual(locator, entry.path) || isInside(entry.path, locator),
      ),
  );
}

/**
 * The logs that do not go for their age: the newest of each open pull
 * request, because it says why that pull request is stuck, however long.
 */
function agelessLogs(plan: Planning, timeOf: (row: ResourceRecord) => number): Set<string> {
  const { openRuns } = plan.input;
  const logs = plan.local.filter((row) => row.kind === "transcript");
  if (openRuns === null) return new Set(logs.map((row) => row.id));
  const newest = new Map<string, ResourceRecord>();
  for (const row of logs) {
    const thread = row.owner.kind === "run" ? openRuns.get(row.owner.id) : undefined;
    if (thread === undefined) continue;
    const best = newest.get(thread);
    if (best === undefined || timeOf(row) > timeOf(best)) newest.set(thread, row);
  }
  return new Set([...newest.values()].map((row) => row.id));
}

export function pruneFiles(plan: Planning, sweepableRoots: readonly RootListing[]): void {
  const { policy } = plan.input;
  const tracked = trackedPaths(plan);
  const fileItem = (listing: RootListing, entry: RootEntry, removable: boolean): Prunable => ({
    bytes: entry.bytes,
    timeMs: entry.newestMtimeMs,
    removable: removable && entry.complete,
    remove: (reason) => {
      const { path: target, bytes } = entry;
      plan.pathActions.push({
        type: "remove-path",
        path: target,
        root: listing.path,
        role: listing.role,
        reason,
        bytes,
      });
    },
  });

  const timeOf = (row: ResourceRecord): number =>
    plan.input.measured.get(row.id)?.newestMtimeMs || row.createdAt.getTime();
  const ageless = agelessLogs(plan, timeOf);
  const transcripts: Prunable[] = plan.local
    .filter((row) => row.kind === "transcript" && !plan.leaving(row.id))
    .map((row) => ({
      bytes: plan.bytesOf(row) ?? 0,
      timeMs: timeOf(row),
      removable: plan.evictable(row),
      ageless: ageless.has(row.id),
      remove: (reason) => plan.selected.set(row.id, reason),
    }));
  const logs: Prunable[] = [];
  for (const listing of sweepableRoots) {
    const files = untracked(listing, tracked);
    if (listing.role === "transcripts") {
      transcripts.push(...files.map((entry) => fileItem(listing, entry, true)));
    } else if (listing.role === "logs") {
      const newestFirst = [...files].sort((a, b) => b.newestMtimeMs - a.newestMtimeMs);
      newestFirst.forEach((entry, index) => {
        logs.push(fileItem(listing, entry, index >= policy.logs.keepNewest));
      });
    }
  }
  pruneCategory(plan.now, transcripts, policy.transcripts);
  pruneCategory(plan.now, logs, policy.logs);
}

export function sweepOrphans(plan: Planning, sweepableRoots: readonly RootListing[]): void {
  const tracked = trackedPaths(plan);
  const local = pathLocators(plan.local);
  const remote = pathLocators(plan.remote);
  const old = (entry: RootEntry): boolean =>
    plan.now - entry.newestMtimeMs >= plan.input.policy.orphanGraceMs;
  for (const listing of sweepableRoots) {
    if (listing.role === "transcripts" || listing.role === "logs") continue;
    for (const entry of untracked(listing, local)) {
      if (!old(entry) || !remote.some((locator) => isInsideOrEqual(locator, entry.path))) continue;
      plan.warn(
        "tracked-by-other-host",
        `${entry.path} is registered by another host; it is kept in case both share this volume`,
      );
    }
    for (const entry of untracked(listing, tracked)) {
      // An entry we could not read fully may hide a recent write: leave it.
      if (!entry.complete) continue;
      if (!old(entry)) continue;
      // Listed twice (as a child of a swept parent)? The parent covers it.
      if (plan.pathActions.some((action) => isInsideOrEqual(action.path, entry.path))) continue;
      plan.pathActions.push({
        type: "remove-path",
        path: entry.path,
        root: listing.path,
        role: listing.role,
        reason: "orphan",
        bytes: entry.bytes,
      });
    }
  }
}

/** When still over budget after everything else, evict idle things, oldest first. */
export function relieveDiskPressure(plan: Planning, usedBytes: number | null): void {
  const { disk, policy } = plan.input;
  const freed = plan.freedBytes();
  const overBudget =
    policy.disk.maxBytes !== null && usedBytes !== null
      ? usedBytes - freed - policy.disk.maxBytes
      : 0;
  const underFree =
    policy.disk.minFreeBytes !== null && disk !== null
      ? policy.disk.minFreeBytes - (disk.freeBytes + freed)
      : 0;
  let excess = Math.max(overBudget, underFree, 0);
  if (excess <= 0) return;

  // Kept checkouts first (each is rebuilt from the cache in seconds), and only
  // then the shared stores, which every later job would have to refill.
  const idle = plan.local.filter(
    (row) =>
      PATH_KINDS.has(row.kind) &&
      !SHARED_STORE_KINDS.has(row.kind) &&
      !LEASED_OWNER_KINDS.has(row.owner.kind),
  );
  excess = evictOldest(plan, idle, excess, "disk-pressure");
  excess = evictOldest(
    plan,
    plan.local.filter((row) => SHARED_STORE_KINDS.has(row.kind)),
    excess,
    "disk-pressure",
  );
  if (excess > 0) {
    plan.warn(
      "over-budget",
      `${String(excess)} bytes over the disk limits with nothing left that is safe to remove`,
    );
    nameSilentHosts(plan);
  }
}

/**
 * Says whose checkouts take the space when a host that has gone silent left
 * some in this host's directories: a container that came back under another
 * name leaves them on its volume. Only a person can tell that the host is gone.
 */
function nameSilentHosts(plan: Planning): void {
  const left = new Map<string, number>();
  const silentMs = hostSilentMs(plan.input.policy);
  for (const row of plan.remote) {
    const here = plan.input.roots.some((root) => isInside(root.path, row.locator));
    if (!PATH_KINDS.has(row.kind) || row.locator === "" || !here) continue;
    if (plan.leaving(row.id) || plan.inUse(row) || plan.silentForMs(row) < silentMs) continue;
    left.set(row.host, (left.get(row.host) ?? 0) + 1);
  }
  for (const [host, count] of left) {
    plan.warn(
      "silent-host",
      `${String(count)} entries here belong to ${host}, which has been silent; if it is gone for good, run: hail gc --host-gone ${host}`,
    );
  }
}
