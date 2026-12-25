/**
 * The janitor's decision, as a pure function: given the ledger, the live
 * leases, what is on disk, free space and policy, return the list of things
 * to remove. No clock, no file system, no database; the executor supplies the
 * facts and carries out the answer.
 *
 * What the decision guarantees:
 * - A resource whose owner or holder lease is alive is never removed, not
 *   even past its expiry, and neither is anything it depends on.
 * - An unreadable fact never condemns anything: unreadable leases mean
 *   "alive", an unreadable or unmarked root is not swept, an incompletely
 *   measured entry is not swept on age.
 * - Nothing younger than its grace period is removed for being unowned.
 * - A path is never removed while a process or container that could be
 *   writing to it stays, and when both go the process goes first.
 * - Everything else that is expired, ownerless, untracked or over budget is
 *   removed, so repeated runs converge on an empty disk.
 */
import type { DiskSpace } from "../util/diskSpace.js";
import { isRunningKind, Planning } from "./janitorPlanning.js";
import {
  pruneStores,
  pruneFiles,
  relieveDiskPressure,
  sweepOrphans,
  sweepable,
} from "./janitorPrune.js";
import type {
  DiskVerdict,
  JanitorAction,
  JanitorInput,
  JanitorPlan,
  JanitorPolicy,
} from "./janitorTypes.js";
import type { ResourceRecord } from "./resources.js";
import { LEASED_OWNER_KINDS } from "./resources.js";

const MAX_BACKOFF_DOUBLINGS = 8;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60_000;

/**
 * How long a `releasing` row waits before another removal attempt: the base
 * delay doubled per failed attempt, capped at a day. A row with no failed
 * attempt is a removal in progress and gets the base delay.
 */
export function releaseRetryDelayMs(attempts: number, baseMs: number): number {
  const doublings = Math.min(Math.max(attempts, 0), MAX_BACKOFF_DOUBLINGS);
  return Math.min(baseMs * 2 ** doublings, MAX_RETRY_DELAY_MS);
}

/**
 * Judges the disk on what is measured now. Free space that could not be read
 * refuses while a floor is set: a full disk must not go unseen because it
 * could not be asked. Over budget comes first, because it holds until the
 * next cleaning pass; free space is read again before every claim.
 */
export function evaluateDisk(
  disk: DiskSpace | null,
  usedBytes: number | null,
  limits: JanitorPolicy["disk"],
): DiskVerdict {
  const freeBytes = disk?.freeBytes ?? null;
  const facts = { freeBytes, usedBytes };
  if (limits.maxBytes !== null && usedBytes !== null && usedBytes > limits.maxBytes) {
    return { acceptAgentJobs: false, reason: "max-disk", ...facts };
  }
  if (limits.minFreeBytes !== null && freeBytes === null) {
    return { acceptAgentJobs: false, reason: "disk-unreadable", ...facts };
  }
  if (limits.minFreeBytes !== null && freeBytes !== null && freeBytes < limits.minFreeBytes) {
    return { acceptAgentJobs: false, reason: "min-free-disk", ...facts };
  }
  return { acceptAgentJobs: true, reason: null, ...facts };
}
function selectByLeaseAndExpiry(plan: Planning): void {
  const { policy } = plan.input;
  for (const row of plan.local) {
    if (row.state === "releasing") {
      const wait = releaseRetryDelayMs(row.attempts, policy.releaseRetryMs);
      if (plan.now - row.updatedAt.getTime() >= wait) plan.selected.set(row.id, "retry-release");
      continue;
    }
    const expired = row.expiresAt.getTime() <= plan.now;
    if (plan.inUse(row)) {
      if (expired) {
        plan.warn("expired-in-use", `${row.kind} ${row.locator} is past its expiry`, row.id);
      }
      continue;
    }
    if (expired) {
      plan.selected.set(row.id, "expired");
    } else if (
      LEASED_OWNER_KINDS.has(row.owner.kind) &&
      plan.now - row.createdAt.getTime() >= policy.ownerGoneGraceMs
    ) {
      plan.selected.set(row.id, "owner-gone");
    }
  }
}

function forgetGoneHosts(plan: Planning): void {
  const lastSeen = new Map(plan.input.hosts.map((host) => [host.host, host.lastSeenAt.getTime()]));
  for (const row of plan.remote) {
    if (plan.inUse(row)) continue;
    // A host that never ran a janitor is judged by its row's last sign of life.
    const sign =
      lastSeen.get(row.host) ?? Math.max(row.updatedAt.getTime(), row.lastUsedAt.getTime());
    if (plan.now - sign >= plan.input.policy.hostGoneAfterMs) plan.forgotten.add(row.id);
  }
}

/**
 * Unselects anything still needed by a resource that is staying, and any
 * path whose possible writer (a process or container) is staying. Repeats
 * until nothing changes, because each unselection can strand another row.
 */
function keepWhatIsNeeded(plan: Planning): void {
  for (let changed = true; changed;) {
    changed = false;
    for (const row of plan.local) {
      if (!plan.selected.has(row.id)) continue;
      if (!plan.unneeded(row)) {
        plan.warn("needed-by-live", `${row.kind} ${row.locator} is needed by a resource`, row.id);
      } else if (plan.writerStaying(row)) {
        const detail = `${row.kind} ${row.locator} may still be written by a process that is not being stopped`;
        plan.warn("writer-alive", detail, row.id);
      } else {
        continue;
      }
      plan.selected.delete(row.id);
      changed = true;
    }
  }
}
/**
 * Processes and containers are stopped before ANYTHING else is removed,
 * whatever the dependency depths say: a live process keeps files open,
 * rewrites what is being deleted, and can swap a directory for a link under
 * the removal. After them come credential files (the shortest-lived
 * secret-bearing thing), then the rest.
 */
function kindRank(row: ResourceRecord): number {
  if (isRunningKind(row)) return 0;
  return row.kind === "credential-file" ? 1 : 2;
}

/**
 * Orders releases: everything that runs first, then by dependency so that a
 * resource precedes the one it depends on. The one case where the two rules
 * disagree (a path that depends on a process) is settled for stopping the
 * process first.
 */
function orderReleases(plan: Planning): ResourceRecord[] {
  const chosen = plan.local.filter((row) => plan.selected.has(row.id));
  const byId = new Map(chosen.map((row) => [row.id, row]));
  const depth = (row: ResourceRecord, seen: ReadonlySet<string>): number => {
    const parent = row.dependsOn === null ? undefined : byId.get(row.dependsOn);
    if (parent === undefined || seen.has(parent.id)) return 0;
    return 1 + depth(parent, new Set([...seen, row.id]));
  };
  const depths = new Map(chosen.map((row) => [row.id, depth(row, new Set())]));
  const running = (row: ResourceRecord): number => (isRunningKind(row) ? 0 : 1);
  return chosen.sort(
    (a, b) =>
      running(a) - running(b) ||
      (depths.get(b.id) ?? 0) - (depths.get(a.id) ?? 0) ||
      kindRank(a) - kindRank(b) ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Decides what the janitor on `input.host` should remove. Pure and
 * deterministic: the same input always gives the same plan, in the same
 * order, so a dry run shows exactly what a real run would do.
 */
export function planJanitor(input: JanitorInput): JanitorPlan {
  const plan = new Planning(input);
  if (!input.owners.readable) {
    plan.warn("owners-unreadable", "leases could not be read; every leased owner counts as alive");
  }
  const readableRoots = input.roots.filter((listing) => listing.readable);
  const usedBytes =
    readableRoots.length === 0
      ? null
      : readableRoots.reduce((sum, listing) => sum + listing.totalBytes, 0);
  if (input.disk === null && input.policy.disk.minFreeBytes !== null) {
    plan.warn(
      "disk-unreadable",
      "free disk space could not be read; jobs that need a checkout wait until it can be",
    );
  }
  const sweepableRoots = input.roots.filter((listing) => sweepable(plan, listing));

  forgetGoneHosts(plan);
  selectByLeaseAndExpiry(plan);
  keepWhatIsNeeded(plan);
  pruneFiles(plan, sweepableRoots);
  pruneStores(plan);
  sweepOrphans(plan, sweepableRoots);
  relieveDiskPressure(plan, usedBytes);

  const actions: JanitorAction[] = [];
  for (const row of orderReleases(plan)) {
    const reason = plan.selected.get(row.id);
    if (reason === undefined) continue;
    const { id: resourceId, kind, locator, version } = row;
    const bytes = plan.bytesOf(row);
    actions.push({ type: "release", resourceId, kind, locator, reason, version, bytes });
  }
  actions.push(...[...plan.pathActions].sort((a, b) => a.path.localeCompare(b.path)));
  for (const row of plan.remote) {
    if (!plan.forgotten.has(row.id)) continue;
    const { id: resourceId, kind, locator, host } = row;
    actions.push({ type: "forget", resourceId, kind, locator, host, reason: "host-gone" });
  }
  return {
    actions,
    warnings: plan.warnings,
    disk: evaluateDisk(input.disk, usedBytes, input.policy.disk),
    expectedFreedBytes: plan.freedBytes(),
  };
}
