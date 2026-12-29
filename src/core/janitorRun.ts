/**
 * The janitor's executor: gathers the facts, asks {@link planJanitor} what to
 * do, and does it. This is what `hail gc`, the `hail tick` janitor task and
 * worker start-up run.
 *
 * It is safe to run late, twice, or on several hosts at once: every release
 * is a compare-and-set in the ledger, every deletion is confined to a managed
 * root and re-checked immediately before it happens, and a dry run writes
 * nothing at all.
 */
import path from "node:path";

import type { DiskSpace } from "../util/diskSpace.js";
import { measureTree, readDiskSpace } from "../util/diskSpace.js";
import { isInside, isInsideOrEqual, removeTree } from "../util/fsRemove.js";
import { evaluateDisk, planJanitor } from "./janitor.js";
import type { ManagedRoot, RootState } from "./janitorScan.js";
import { assertUsableRoots, measureResources, rootState, scanRoot } from "./janitorScan.js";
import type {
  DiskVerdict,
  JanitorAction,
  JanitorPolicy,
  JanitorWarning,
  OwnerLiveness,
} from "./janitorTypes.js";
import type { CleanupLog, Removers } from "./resourceTracking.js";
import { isRunningKind, mayWriteTo, pathLocators } from "./janitorPlanning.js";
import { pathRemovers, releaseResource } from "./resourceTracking.js";
import type { OwnerRef, ResourceRecord, ResourceStore } from "./resources.js";
import { LEASED_OWNER_KINDS, PATH_KINDS, SHARED_STORE_KINDS, ownerKey } from "./resources.js";

/**
 * Answers which leased owners (jobs, agent runs) are alive. The janitor asks
 * AFTER it has read the ledger, so an owner that registered a resource in
 * between is seen alive.
 */
export interface LeaseReader {
  /** Returns the subset of `owners` that hold a live lease. Throws when it cannot tell. */
  liveOwners(owners: readonly OwnerRef[]): Promise<readonly OwnerRef[]>;
}

/**
 * Ends the agent runs whose host has gone, so what they own can be reclaimed
 * and retention applies to them.
 */
export interface LostRunMarker {
  /**
   * Marks as lost every unfinished run whose heartbeat and job claim have
   * both been silent for `staleSeconds`, never one with either still alive.
   * @returns the ids of the runs this call ended.
   */
  markLost(staleSeconds: number): Promise<readonly string[]>;
}

/** Says which runs belong to a pull request that is still open. */
export interface OpenRunReader {
  /** The pull request (thread key) of each of these runs whose pull request is open, by run id. */
  openRuns(runIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

/**
 * Housekeeping another module contributes to a janitor run, such as pruning
 * git worktree records after checkouts were removed. It must be idempotent.
 */
export interface MaintenanceTask {
  /** Stable dotted lowercase name for logs. */
  readonly id: string;
  run(): Promise<void>;
}

/** Everything the janitor needs; all of it injected. */
export interface JanitorDeps {
  readonly store: ResourceStore;
  readonly leases: LeaseReader;
  readonly runs: LostRunMarker & OpenRunReader;
  /** This machine's identity in the ledger. */
  readonly host: string;
  /** This installation's id, as the marker files name it. */
  readonly installation: string;
  /** The directories the bot owns. They must not contain one another. */
  readonly roots: readonly ManagedRoot[];
  readonly policy: JanitorPolicy;
  /**
   * Removers for kinds that are not paths (`process`, `container`, `branch`,
   * `pending-review`). Path kinds are always removed by the built-in,
   * root-confined remover.
   */
  readonly removers?: Removers;
  /** Opens agent-owned entries for host cleanup after the process marker is reaped. */
  readonly openPath?: (directory: string) => Promise<void>;
  /**
   * True when the worker that started the process of a row still runs. Such a
   * worker ends the process itself, also after its claim ran out, so the
   * process and the files without a live owner wait for a later run. Absent:
   * no worker is looked for. Not asked about a row that has expired.
   */
  readonly starterLives?: (row: ResourceRecord) => Promise<boolean>;
  /**
   * Takes the lock under which a shared store (a `cache` row, or an entry of
   * a `cache` or `deps` root) is used, by its path, without waiting. Null when
   * somebody holds it: the store is then kept for a later run.
   */
  readonly lockStore: (target: string) => Promise<(() => Promise<void>) | null>;
  /** Run after the removals of a real (not dry) run. A failure is logged, not fatal. */
  readonly maintenance?: readonly MaintenanceTask[];
  readonly log?: CleanupLog;
  readonly now?: () => Date;
  /** Reads free space; injectable for tests. */
  readonly readDisk?: (target: string) => Promise<DiskSpace | null>;
  /**
   * Reads the free space that the verdict stored for this host is judged on,
   * which must be what its workers read too. Absent: `readDisk`.
   */
  readonly readHostDisk?: () => Promise<DiskSpace | null>;
}

/** Options for one run. */
export interface JanitorRunOptions {
  /** Report what would be removed and how many bytes; change nothing. */
  readonly dryRun?: boolean;
  /** Stops between actions when aborted; what is left is done by the next run. */
  readonly signal?: AbortSignal;
}

/** What happened to one planned action. */
export interface JanitorItem {
  readonly action: JanitorAction;
  /**
   * - `planned`: dry run.
   * - `done`: removed (or forgotten).
   * - `skipped`: no longer applies (someone else took it, it was used since
   *   the plan, or the run was aborted).
   * - `failed`: tried and could not; recorded and retried on a later run.
   */
  readonly status: "planned" | "done" | "skipped" | "failed";
  /** Bytes actually freed (`done`) or expected (`planned`). */
  readonly bytes: number;
  readonly detail?: string;
}

/** The result of a run; also what `hail gc --dry-run` prints. */
export interface JanitorReport {
  readonly host: string;
  readonly dryRun: boolean;
  readonly items: readonly JanitorItem[];
  readonly warnings: readonly JanitorWarning[];
  /** Bytes freed, or for a dry run the bytes that would be freed. */
  readonly bytes: number;
  readonly diskBefore: DiskVerdict;
  /** Null for a dry run. */
  readonly diskAfter: DiskVerdict | null;
  /** One line for logs and for a tick result. */
  readonly summary: string;
  /** `done`, `failed`, `skipped`, `planned`, `warnings`, `freedBytes`. */
  readonly counts: Readonly<Record<string, number>>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function leasedRefs(resources: readonly ResourceRecord[]): OwnerRef[] {
  const refs = new Map<string, OwnerRef>();
  for (const row of resources) {
    for (const ref of [row.owner, row.holder]) {
      if (ref !== null && LEASED_OWNER_KINDS.has(ref.kind)) refs.set(ownerKey(ref), ref);
    }
  }
  return [...refs.values()];
}

async function readLiveness(
  deps: JanitorDeps,
  rows: readonly ResourceRecord[],
): Promise<OwnerLiveness> {
  try {
    const live = await deps.leases.liveOwners(leasedRefs(rows));
    return { readable: true, live: new Set(live.map(ownerKey)) };
  } catch (error) {
    deps.log?.event("gc.leases.unreadable", { error: message(error) });
    return { readable: false, live: new Set() };
  }
}

/** The runs behind the logs on this host whose pull request is open, or null when that cannot be read. */
async function readOpenRuns(
  deps: JanitorDeps,
  rows: readonly ResourceRecord[],
): Promise<ReadonlyMap<string, string> | null> {
  const logs = rows.filter((row) => row.kind === "transcript" && row.host === deps.host);
  const ids = logs.filter((row) => row.owner.kind === "run").map((row) => row.owner.id);
  if (ids.length === 0) return new Map();
  try {
    return await deps.runs.openRuns(ids);
  } catch (error) {
    deps.log?.event("gc.runs.failed", { error: message(error) });
    return null;
  }
}

/** A failure here condemns nothing: the runs stay alive and the next janitor tries again. */
async function endLostRuns(deps: JanitorDeps): Promise<void> {
  try {
    const lost = await deps.runs.markLost(Math.ceil(deps.policy.runLostAfterMs / 1000));
    if (lost.length > 0)
      deps.log?.event("gc.runs.lost", { count: lost.length, runs: lost.join(" ") });
  } catch (error) {
    deps.log?.event("gc.runs.failed", { error: message(error) });
  }
}

type Outcome = Pick<JanitorItem, "status" | "bytes" | "detail">;

/**
 * Removes an untracked path, after checking again that it is still untracked
 * and untouched: between the scan and now a job may have registered and
 * created exactly this path.
 */
async function removeUntracked(
  deps: JanitorDeps,
  action: Extract<JanitorAction, { type: "remove-path" }>,
  scannedMtimeMs: number | undefined,
): Promise<Outcome> {
  // Every host's rows: another worker may use the same volume.
  const live = await deps.store.list();
  const claimed = live.some(
    (row) =>
      PATH_KINDS.has(row.kind) &&
      row.locator !== "" &&
      (isInsideOrEqual(row.locator, action.path) || isInside(action.path, row.locator)),
  );
  if (claimed) return { status: "skipped", bytes: 0, detail: "registered since the scan" };
  const current = await measureTree(action.path);
  if (!current.exists) return { status: "done", bytes: 0, detail: "already gone" };
  if (scannedMtimeMs !== undefined && current.newestMtimeMs > scannedMtimeMs) {
    return { status: "skipped", bytes: 0, detail: "written since the scan" };
  }
  const result = await removeTree(action.path, { root: action.root });
  if (result.removed) return { status: "done", bytes: result.bytes };
  const code = result.failures[0]?.code ?? "unknown";
  return {
    status: "failed",
    bytes: result.bytes,
    detail: `${String(result.failureCount)} entries could not be removed (first: ${code})`,
  };
}

/** The path of a shared store an action removes; null for anything else. */
function sharedStoreOf(action: JanitorAction): string | null {
  if (action.type === "release") {
    return SHARED_STORE_KINDS.has(action.kind) && action.locator !== "" ? action.locator : null;
  }
  if (action.type === "forget") return null;
  return action.role === "cache" || action.role === "deps" ? action.path : null;
}

/** Carries out one action, holding the store's lock where it needs one. */
async function performLocked(
  deps: JanitorDeps,
  removers: Removers,
  action: JanitorAction,
  scannedMtimeMs: number | undefined,
): Promise<Outcome> {
  const store = sharedStoreOf(action);
  if (store === null) return perform(deps, removers, action, scannedMtimeMs);
  const unlock = await deps.lockStore(store);
  if (unlock === null) return { status: "skipped", bytes: 0, detail: "in use" };
  try {
    return await perform(deps, removers, action, scannedMtimeMs);
  } finally {
    await unlock().catch((error: unknown) => {
      deps.log?.event("gc.lock.lost", { target: store, error: message(error) });
    });
  }
}

async function perform(
  deps: JanitorDeps,
  removers: Removers,
  action: JanitorAction,
  scannedMtimeMs: number | undefined,
): Promise<Outcome> {
  if (action.type === "forget") {
    const forgotten = await deps.store.forget(action.resourceId, action.reason);
    return { status: forgotten ? "done" : "skipped", bytes: 0 };
  }
  if (action.type === "remove-path") return removeUntracked(deps, action, scannedMtimeMs);
  if (deps.openPath !== undefined) {
    const resource = await deps.store.get(action.resourceId);
    if (resource !== null && PATH_KINDS.has(resource.kind) && resource.locator !== "") {
      await deps.openPath(resource.locator);
    }
  }
  const result = await releaseResource(
    { store: deps.store, removers, ...(deps.log === undefined ? {} : { log: deps.log }) },
    action.resourceId,
    { ifVersion: action.version, staleAfterMs: deps.policy.releaseRetryMs },
  );
  if (result.status === "released") return { status: "done", bytes: result.bytes };
  if (result.status === "failed") return { status: "failed", bytes: 0, detail: result.error };
  return { status: "skipped", bytes: 0, detail: "changed or taken since the plan" };
}

function summarise(
  dryRun: boolean,
  items: readonly JanitorItem[],
  warnings: number,
  bytes: number,
): Pick<JanitorReport, "summary" | "counts"> {
  const count = (status: JanitorItem["status"]): number =>
    items.filter((item) => item.status === status).length;
  const counts = {
    done: count("done"),
    failed: count("failed"),
    skipped: count("skipped"),
    planned: count("planned"),
    warnings,
    freedBytes: bytes,
  };
  const summary = dryRun
    ? `dry run: ${String(counts.planned)} removals planned, ${String(bytes)} bytes`
    : `${String(counts.done)} removed, ${String(counts.failed)} failed, ` +
      `${String(counts.skipped)} skipped, ${String(bytes)} bytes freed`;
  return { summary, counts };
}

/**
 * Stores the verdict for this host and logs a change exactly once, however
 * many janitors and workers reach the same conclusion.
 */
async function announceDisk(
  deps: Pick<JanitorDeps, "store" | "host" | "log">,
  verdict: DiskVerdict,
): Promise<boolean> {
  const changed = await deps.store.setDiskBlocked(deps.host, verdict.reason);
  if (changed) {
    deps.log?.event(verdict.acceptAgentJobs ? "disk.recovered" : "disk.blocked", {
      host: deps.host,
      reason: verdict.reason,
      freeBytes: verdict.freeBytes,
      usedBytes: verdict.usedBytes,
    });
  }
  return changed;
}

/**
 * Runs the janitor once on this host.
 *
 * Order matters and is fixed: lost runs are ended before anything is read, so
 * their resources go in this run; the ledger is read first and the leases second
 * (an owner that appears in between is alive, never the reverse), the disk is
 * scanned third, and each deletion re-checks its precondition at the moment
 * it happens.
 *
 * @throws {RootConfigError} for unusable roots, before anything is read or removed.
 */
export async function runJanitor(
  deps: JanitorDeps,
  options: JanitorRunOptions = {},
): Promise<JanitorReport> {
  assertUsableRoots(deps.roots);
  const dryRun = options.dryRun === true;
  const readDisk = deps.readDisk ?? readDiskSpace;
  const diskPath = (deps.roots.find((root) => root.role === "work") ?? deps.roots[0])?.path;
  const states = new Map<ManagedRoot, RootState>();
  for (const root of deps.roots) states.set(root, await rootState(root.path, deps.installation));
  // Nothing at all is deleted through a link or from another installation, not even what a row names.
  const removable = [...states]
    .filter(([, state]) => state === "ours" || state === "unmarked")
    .map(([root]) => root.path);
  // Path kinds always use the confined remover; it cannot be overridden.
  const removers = { ...deps.removers, ...pathRemovers(removable, deps.host) };

  if (!dryRun) {
    await deps.store.heartbeatHost(deps.host);
    await endLostRuns(deps);
  }
  const resources = await deps.store.list();
  const owners = await readLiveness(deps, resources);
  const openRuns = await readOpenRuns(deps, resources);
  const hosts = await deps.store.listHosts();
  const hostClock = await deps.store.hostClock();
  const tracked = pathLocators(resources);
  const listings = [];
  for (const [root, state] of states) listings.push(await scanRoot(root, tracked, state));
  const measured = await measureResources(resources, deps.host, listings);
  const disk = diskPath === undefined ? null : await readDisk(diskPath);

  const plan = planJanitor({
    now: (deps.now ?? (() => new Date()))(),
    hostClock,
    host: deps.host,
    resources,
    owners,
    openRuns,
    hosts,
    measured,
    roots: listings,
    disk,
    policy: deps.policy,
  });
  for (const warning of plan.warnings) {
    deps.log?.event("gc.warning", { code: warning.code, detail: warning.detail });
  }
  const scannedMtime = new Map<string, number>();
  for (const listing of listings) {
    for (const entry of listing.entries) {
      scannedMtime.set(path.resolve(entry.path), entry.newestMtimeMs);
    }
  }

  let kept = false;
  /**
   * True for a process whose worker still runs, and from then on for every
   * row without a live owner: a process depends on the row of its checkout,
   * but the rows do not tell of every file it writes to. Processes
   * come first in a plan. In doubt a process stays: a list that cannot be
   * read could not confirm its end either.
   */
  const inHand = async (row: ResourceRecord): Promise<boolean> => {
    if (row.kind === "process") {
      const lives = (await deps.starterLives?.(row).catch(() => true)) ?? false;
      kept ||= lives;
      return lives;
    }
    return kept;
  };

  const items: JanitorItem[] = [];
  const byId = new Map(resources.map((row) => [row.id, row]));
  // Processes and containers this run tried to stop and could not confirm stopped.
  const unstopped: ResourceRecord[] = [];
  // Rows this run meant to remove and did not. What they depend on stays as well.
  const stayed = new Set<string>();
  for (const action of plan.actions) {
    if (dryRun) {
      const bytes = action.type === "forget" ? 0 : (action.bytes ?? 0);
      items.push({ action, status: "planned", bytes });
      continue;
    }
    let outcome: Outcome;
    const row = action.type === "release" ? byId.get(action.resourceId) : undefined;
    if (options.signal?.aborted === true) {
      outcome = { status: "skipped", bytes: 0, detail: "run aborted" };
    } else if (row !== undefined && unstopped.some((runner) => mayWriteTo(runner, row))) {
      // Never delete under a writer that may still be alive; retried next run.
      outcome = { status: "skipped", bytes: 0, detail: "its process could not be stopped" };
    } else if (
      row !== undefined &&
      resources.some((r) => r.dependsOn === row.id && stayed.has(r.id))
    ) {
      outcome = { status: "skipped", bytes: 0, detail: "a resource that needs it is still there" };
    } else if (row !== undefined && action.reason === "owner-gone" && (await inHand(row))) {
      outcome = { status: "skipped", bytes: 0, detail: "a worker that started a process runs" };
    } else {
      const mtime =
        action.type === "remove-path" ? scannedMtime.get(path.resolve(action.path)) : undefined;
      // One action failing (even a refusal to touch an unsafe path) must not
      // stop the rest of the cleanup.
      outcome = await performLocked(deps, removers, action, mtime).catch(
        (error: unknown): Outcome => ({
          status: "failed",
          bytes: 0,
          detail: message(error),
        }),
      );
    }
    if (row !== undefined && outcome.status !== "done") {
      stayed.add(row.id);
      if (isRunningKind(row)) unstopped.push(row);
    }
    items.push({ action, ...outcome });
    deps.log?.event(outcome.status === "failed" ? "gc.failed" : `gc.${action.type}`, {
      target: action.type === "remove-path" ? action.path : action.locator,
      reason: action.reason,
      status: outcome.status,
      bytes: outcome.bytes,
      ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
    });
  }

  const bytes = items.reduce((sum, item) => sum + item.bytes, 0);
  let diskAfter: DiskVerdict | null = null;
  if (!dryRun) {
    for (const task of deps.maintenance ?? []) {
      await task.run().catch((error: unknown) => {
        deps.log?.event("gc.maintenance.failed", { task: task.id, error: message(error) });
      });
    }
    const used = plan.disk.usedBytes === null ? null : Math.max(plan.disk.usedBytes - bytes, 0);
    const readAfter = deps.readHostDisk ?? (() => readDisk(diskPath ?? ""));
    const free = await readAfter();
    diskAfter = evaluateDisk(free, used, deps.policy.disk);
    await announceDisk(deps, diskAfter);
  }
  const report: JanitorReport = {
    host: deps.host,
    dryRun,
    items,
    warnings: plan.warnings,
    bytes,
    diskBefore: plan.disk,
    diskAfter,
    ...summarise(dryRun, items, plan.warnings.length, bytes),
  };
  deps.log?.event("gc.done", { dryRun, ...report.counts });
  return report;
}

/** The answer to "may this worker claim an agent job right now?". */
export interface AgentDiskCheck {
  readonly accept: boolean;
  readonly reason: DiskVerdict["reason"];
  /** True for the one caller that should tell humans about the change. */
  readonly announce: boolean;
}

/**
 * The cheap check a worker makes before claiming an agent job: free space
 * now, plus the usage verdict the last janitor run stored for this host
 * (measuring usage is the janitor's job, not the claim path's).
 *
 * A worker refuses agent jobs while this says no; short jobs keep flowing.
 * `announce` is true for exactly one caller per change, so "the disk is
 * full" is said once, not once per poll.
 */
export async function checkDiskForAgentJobs(
  deps: Pick<JanitorDeps, "store" | "host" | "log" | "readDisk" | "policy"> & {
    /** A path on the file system that holds the work root. */
    readonly diskPath: string;
  },
): Promise<AgentDiskCheck> {
  const known = (await deps.store.listHosts()).find((host) => host.host === deps.host);
  // Only a janitor run can replace an over-budget verdict: it alone measures usage.
  if (known?.diskBlocked === "max-disk") {
    return { accept: false, reason: "max-disk", announce: false };
  }
  const disk = await (deps.readDisk ?? readDiskSpace)(deps.diskPath);
  const verdict = evaluateDisk(disk, null, deps.policy.disk);
  const announce = await announceDisk(deps, verdict);
  return { accept: verdict.acceptAgentJobs, reason: verdict.reason, announce };
}
