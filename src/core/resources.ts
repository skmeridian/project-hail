/**
 * The resource ledger: the record of every durable side resource the bot
 * creates (directories, files, processes, containers, branches).
 *
 * The rule the ledger exists for: **register before create, release in
 * `finally`.** A resource that is in the ledger can always be found and
 * removed by the janitor, even when the process that made it crashed between
 * two statements. A resource that is not in the ledger is an orphan, and the
 * janitor removes orphans it finds inside the managed roots.
 *
 * This file holds the types and the store contract only; it has no IO.
 */
import path from "node:path";

/** Every kind of resource the ledger tracks. */
export const RESOURCE_KINDS = [
  "workspace",
  "tempdir",
  "transcript",
  "process",
  "container",
  "branch",
  "worktree",
  "cache",
  // A per-job directory that a child process's HOME, temp and cache variables point at.
  "job-home",
  // A lock file (a git index lock, for example) that a killed process would leave behind.
  "git-lock",
  // A short-lived credential or helper file. Removed first, kept shortest.
  "credential-file",
  // A review the bot started on the code host and has not published yet.
  "pending-review",
] as const;

/** A kind of tracked resource. */
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** Kinds whose locator is an absolute path on the host that created them. */
export const PATH_KINDS: ReadonlySet<ResourceKind> = new Set<ResourceKind>([
  "workspace",
  "tempdir",
  "transcript",
  "worktree",
  "cache",
  "job-home",
  "git-lock",
  "credential-file",
]);

/**
 * Shared stores that many jobs borrow from (git object mirrors, and the
 * dependency store, which is the `cache` kind under the `deps` root). They are bounded by a quota and
 * an idle limit, evicted least recently used first, and never while a live
 * resource depends on them.
 */
export const SHARED_STORE_KINDS: ReadonlySet<ResourceKind> = new Set<ResourceKind>(["cache"]);

/**
 * Kinds that live outside any one machine (a branch or an unpublished review
 * on the code host), so a
 * janitor on any host may release them.
 */
export const HOSTLESS_KINDS: ReadonlySet<ResourceKind> = new Set<ResourceKind>([
  "branch",
  "pending-review",
]);

/**
 * Who answers for a resource.
 * - `job` and `run` owners hold a lease: when the lease is gone the resource
 *   is garbage, whatever its expiry says.
 * - `thread` and `host` owners hold no lease; only the expiry (and disk
 *   pressure) ends the resource. `host` is for what a machine keeps for
 *   itself, such as its git object cache.
 */
export type OwnerKind = "job" | "run" | "thread" | "host";

/** Owner kinds whose liveness can be read from a lease. */
export const LEASED_OWNER_KINDS: ReadonlySet<OwnerKind> = new Set<OwnerKind>(["job", "run"]);

/** A reference to the owner (or current holder) of a resource. */
export interface OwnerRef {
  readonly kind: OwnerKind;
  /** Job id, run id, thread key, or host name. */
  readonly id: string;
  /**
   * The lease generation the owner had when it registered the resource (for
   * a job: its attempt counter at claim). When set, a later claim of the same
   * job is a DIFFERENT owner, so a crashed attempt's leftovers are not kept
   * alive by the retry.
   */
  readonly lease?: string;
}

/**
 * The key an owner is known by in a liveness set: `kind:id` or
 * `kind:id@lease`. One function builds it everywhere so a lease reader and
 * the janitor can never disagree about spelling.
 */
export function ownerKey(owner: OwnerRef): string {
  const base = `${owner.kind}:${owner.id}`;
  return owner.lease === undefined ? base : `${base}@${owner.lease}`;
}

/**
 * - `active`: registered; the thing may exist.
 * - `releasing`: someone is removing it, or a removal failed and will be
 *   retried. The thing may still exist.
 * - `released`: verified gone (or deliberately forgotten). Terminal.
 */
export type ResourceState = "active" | "releasing" | "released";

/** One row of the ledger. */
export interface ResourceRecord {
  readonly id: string;
  readonly kind: ResourceKind;
  /** Absolute path, process id, container id, or `repo:branch`, by kind. */
  readonly locator: string;
  /** The machine identity that created it; removal of local kinds happens there. */
  readonly host: string;
  readonly owner: OwnerRef;
  /**
   * Who is using the resource right now, when that differs from the owner (a
   * job working in a workspace kept for its thread). A resource with a live
   * holder is never removed.
   */
  readonly holder: OwnerRef | null;
  /**
   * Another resource this one needs (a workspace needs the object cache it
   * borrows from; a worktree needs its repository). The needed resource is
   * never removed before this one.
   */
  readonly dependsOn: string | null;
  readonly state: ResourceState;
  /**
   * Counts every change to the row. A janitor that planned a removal passes
   * the version it saw, so a resource that was used, held or newly depended
   * on in the meantime is not removed on a stale decision.
   */
  readonly version: number;
  /** Last known size; null when never measured or not meaningful. */
  readonly sizeBytes: number | null;
  readonly createdAt: Date;
  /** Hard ceiling: every resource has one, so nothing is immortal by accident. */
  readonly expiresAt: Date;
  /** Drives least-recently-used eviction. */
  readonly lastUsedAt: Date;
  /** Last state change or removal attempt. */
  readonly updatedAt: Date;
  readonly releasedAt: Date | null;
  /** Failed removal attempts so far. */
  readonly attempts: number;
  /** Why the last removal attempt failed; for humans. */
  readonly error: string | null;
  /** Small kind-specific facts. Never secrets. */
  readonly meta: Readonly<Record<string, unknown>>;
  /**
   * Tells this resource from an earlier or later one with the same locator:
   * a process start time for a process id, a random value written into a
   * directory. A remover acts only when the generation it finds matches, so
   * a reused process id or path is never mistaken for the registered one.
   */
  readonly generation?: string;
  /**
   * Set for a resource registered as an intent. The creator stamps the same
   * value on the thing itself (an environment tag on a child process, a
   * marker file in a directory), so the janitor can find it even when the
   * creator died before it could record a locator.
   */
  readonly marker?: string;
}

/** The file inside a tracked directory that holds its generation or marker. */
export const RESOURCE_MARKER_FILE = ".hail-resource";

/**
 * A resource that is about to exist but has no locator yet (a process has no
 * id before it is spawned). The intent is recorded first; the locator is
 * attached after creation.
 */
export interface ResourceIntent {
  readonly kind: ResourceKind;
  readonly host: string;
  readonly owner: OwnerRef;
  readonly expiresAt?: Date;
  /** See {@link ResourceRecord.marker}. */
  readonly marker: string;
  readonly dependsOn?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

/** What a caller supplies to register a resource. */
export interface NewResource {
  readonly kind: ResourceKind;
  readonly locator: string;
  readonly host: string;
  readonly owner: OwnerRef;
  /**
   * When the janitor removes it whatever else is true. When omitted the store
   * applies {@link DEFAULT_TTL_MS} for the kind, so a row always has an expiry.
   */
  readonly expiresAt?: Date;
  readonly dependsOn?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  /** See {@link ResourceRecord.generation}. */
  readonly generation?: string;
}

const HOUR_MS = 60 * 60_000;

/**
 * The expiry a resource gets when its creator names none. Generous enough
 * that no healthy job outlives it, finite so that nothing is immortal.
 */
export const DEFAULT_TTL_MS: Readonly<Record<ResourceKind, number>> = {
  workspace: 24 * HOUR_MS,
  worktree: 24 * HOUR_MS,
  tempdir: 24 * HOUR_MS,
  process: 24 * HOUR_MS,
  container: 24 * HOUR_MS,
  transcript: 30 * 24 * HOUR_MS,
  branch: 30 * 24 * HOUR_MS,
  cache: 90 * 24 * HOUR_MS,
  "job-home": 24 * HOUR_MS,
  "git-lock": HOUR_MS,
  "credential-file": HOUR_MS,
  "pending-review": 24 * HOUR_MS,
};

/** A machine that runs (or ran) a janitor, and what it last reported. */
export interface HostRecord {
  readonly host: string;
  /** When a janitor on that host last ran. */
  readonly lastSeenAt: Date;
  /** Non-null while that host refuses agent jobs for lack of disk; the reason. */
  readonly diskBlocked: string | null;
}

/** A live resource already uses this `(host, kind, locator)`. */
export class ResourceConflictError extends Error {
  override readonly name = "ResourceConflictError";
}

/** The resource this one depends on is not `active` (released, or being removed). */
export class ResourceUnavailableError extends Error {
  override readonly name = "ResourceUnavailableError";
}

/**
 * Checks a registration before it reaches storage, identically for every
 * store. A path resource must have an absolute locator: the janitor deletes
 * by locator, and a relative path would mean something different in every
 * process.
 *
 * @throws {TypeError} for an invalid registration.
 */
export function validateNewResource(
  resource: Omit<NewResource, "locator"> & { locator?: string; marker?: string },
): void {
  if (resource.locator === undefined) {
    if ((resource.marker ?? "").trim() === "") {
      throw new TypeError("a resource intent needs a marker to be found by");
    }
  } else if (resource.locator.trim() === "") {
    throw new TypeError("resource locator must not be empty");
  }
  if (resource.host.trim() === "") throw new TypeError("resource host must not be empty");
  if (resource.owner.id.trim() === "") throw new TypeError("resource owner id must not be empty");
  if (
    resource.locator !== undefined &&
    PATH_KINDS.has(resource.kind) &&
    !path.isAbsolute(resource.locator)
  ) {
    throw new TypeError(`${resource.kind} locator must be an absolute path`);
  }
}

/** @throws {TypeError} when `holder` holds no lease, so its death could never be seen. */
export function validateHolder(holder: OwnerRef): void {
  if (!LEASED_OWNER_KINDS.has(holder.kind)) {
    throw new TypeError(`a holder must be a job or a run, not a ${holder.kind}`);
  }
}

/** Filter for {@link ResourceStore.list}. */
export interface ResourceFilter {
  readonly host?: string;
  readonly kinds?: readonly ResourceKind[];
  readonly owner?: OwnerRef;
  /** Default: every state except `released`. */
  readonly states?: readonly ResourceState[];
}

/**
 * The ledger's storage contract. Implemented on Postgres and by an in-memory
 * fake; both pass the same behavioural suite.
 *
 * Every state change is a compare-and-set so that an owner releasing in
 * `finally` and any number of janitors can race without double-acting.
 */
export interface ResourceStore {
  /**
   * Records a resource BEFORE it is created.
   *
   * Throws {@link ResourceConflictError} when a non-released row already has
   * the same `(host, kind, locator)`: two live resources must never share a
   * locator, or removing one would remove the other. Throws
   * {@link ResourceUnavailableError} when `dependsOn` names a resource that
   * is not `active`: nothing may start borrowing from something on its way out.
   */
  register(resource: NewResource): Promise<ResourceRecord>;

  /**
   * Records the intent to create something whose locator is not known yet.
   * The returned row has an empty locator and the marker. Nothing may be
   * spawned without one: an intent row is what lets the janitor find a child
   * whose creator died before {@link attach}.
   */
  registerIntent(intent: ResourceIntent): Promise<ResourceRecord>;

  /**
   * Attaches the locator and generation to an intent once they are known.
   * Idempotent; a no-op for a row that is no longer `active`.
   */
  attach(id: string, locator: string, generation: string): Promise<void>;

  /**
   * Marks a resource released after its creator removed it. Idempotent, and
   * a no-op for an unknown id. Use {@link beginRelease} instead when the
   * removal itself still has to happen and may fail.
   */
  release(id: string): Promise<void>;

  /** Moves the expiry of an `active` resource that is reused on purpose. False when it is not active: do not use it. */
  extend(id: string, expiresAt: Date): Promise<boolean>;
  /** Whether a row that is not released depends on this one. */
  isNeeded(id: string): Promise<boolean>;

  /** Reads one row, or null. */
  get(id: string): Promise<ResourceRecord | null>;

  /** Lists rows, oldest first. */
  list(filter?: ResourceFilter): Promise<ResourceRecord[]>;

  /**
   * Replaces the locator once the real one is known (a process id exists only
   * after the spawn). Only an `active` row can change. Returns false otherwise.
   */
  setLocator(id: string, locator: string): Promise<boolean>;

  /**
   * Marks use: moves `lastUsedAt` to now and optionally moves the expiry or
   * records a size. Only an `active` row can be touched; returns false when
   * the row is being or has been released, and the caller must then not use
   * the resource.
   */
  touch(id: string, change?: { expiresAt?: Date; sizeBytes?: number }): Promise<boolean>;

  /**
   * Records who is using an `active` resource right now (and marks use). The
   * holder must be a leased owner (`job` or `run`), so a holder that dies is
   * noticed. Returns false when the row is not active: do not use it.
   */
  hold(id: string, holder: OwnerRef): Promise<boolean>;

  /**
   * Clears the holder, but only when it still is `holder`: a job that lost
   * its lease and finishes late must not clear the hold of the job that took
   * over. Returns whether it cleared.
   */
  unhold(id: string, holder: OwnerRef): Promise<boolean>;

  /**
   * Takes the right to remove a resource: `active` to `releasing`, or a
   * `releasing` row whose last attempt is at least `staleAfterMs` old (a
   * remover that died). With `ifVersion`, only when the row is unchanged
   * since the caller read it. Returns the row when this caller won, null
   * when someone else holds it, it changed, or it is already released.
   * Exactly one concurrent caller wins.
   */
  beginRelease(
    id: string,
    options: { staleAfterMs: number; ifVersion?: number },
  ): Promise<ResourceRecord | null>;

  /** `releasing` to `released`, after the thing was verified gone. */
  completeRelease(id: string, result?: { sizeBytes?: number; note?: string }): Promise<boolean>;

  /** Records a failed removal: stays `releasing`, attempts + 1, error kept for humans. */
  failRelease(id: string, error: string): Promise<boolean>;

  /**
   * Marks a row released WITHOUT removing anything, for a resource that can
   * no longer be reached (its host is gone for good). The note says why.
   */
  forget(id: string, note: string): Promise<boolean>;

  /** Records that a janitor ran on `host` now. */
  heartbeatHost(host: string): Promise<void>;

  /** Every known host. */
  listHosts(): Promise<HostRecord[]>;

  /** The time on the clock that {@link heartbeatHost} notes. How long a host was silent is measured on it. */
  hostClock(): Promise<Date>;

  /**
   * Sets or clears the "refusing agent jobs for lack of disk" flag of a host.
   * Returns true only when the value CHANGED, so the caller announces a
   * blocked or recovered disk exactly once however many workers notice it.
   */
  setDiskBlocked(host: string, reason: string | null): Promise<boolean>;
}
