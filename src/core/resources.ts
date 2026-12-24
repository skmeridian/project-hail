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
]);

/**
 * Kinds that live outside any one machine (a branch on the code host), so a
 * janitor on any host may release them.
 */
export const HOSTLESS_KINDS: ReadonlySet<ResourceKind> = new Set<ResourceKind>(["branch"]);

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
  /** Small kind-specific facts (for a process: its start time). Never secrets. */
  readonly meta: Readonly<Record<string, unknown>>;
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
};

/** A machine that runs (or ran) a janitor, and what it last reported. */
export interface HostRecord {
  readonly host: string;
  /** When a janitor on that host last ran. */
  readonly lastSeenAt: Date;
  /** Non-null while that host refuses agent jobs for lack of disk; the reason. */
  readonly diskBlocked: string | null;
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
   * Records a resource BEFORE it is created. Rejects (throws) when a
   * non-released row already has the same `(host, kind, locator)`: two live
   * resources must never share a locator, or removing one would remove the
   * other.
   */
  register(resource: NewResource): Promise<ResourceRecord>;

  /**
   * Marks a resource released after its creator removed it. Idempotent, and
   * a no-op for an unknown id. Use {@link beginRelease} instead when the
   * removal itself still has to happen and may fail.
   */
  release(id: string): Promise<void>;

  /** Moves the expiry of an `active` resource that is reused on purpose. */
  extend(id: string, expiresAt: Date): Promise<void>;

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
   * Marks use: moves `lastUsedAt` to now and optionally extends the expiry,
   * records a size, or sets/clears the holder. Only an `active` row can be
   * touched; returns false when the row is being or has been released, and the
   * caller must then not use the resource.
   */
  touch(
    id: string,
    change?: { expiresAt?: Date; sizeBytes?: number; holder?: OwnerRef | null },
  ): Promise<boolean>;

  /**
   * Takes the right to remove a resource: `active` to `releasing`, or a
   * `releasing` row whose last attempt is older than `staleAfterMs` (a remover
   * that died). Returns the row when this caller won, null when someone else
   * holds it or it is already released. Exactly one concurrent caller wins.
   */
  beginRelease(id: string, staleAfterMs: number): Promise<ResourceRecord | null>;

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

  /**
   * Sets or clears the "refusing agent jobs for lack of disk" flag of a host.
   * Returns true only when the value CHANGED, so the caller announces a
   * blocked or recovered disk exactly once however many workers notice it.
   */
  setDiskBlocked(host: string, reason: string | null): Promise<boolean>;

  /** Deletes `released` rows older than `before`, at most `limit`. Returns the count. */
  purgeReleased(before: Date, limit: number): Promise<number>;
}
