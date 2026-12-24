/**
 * Kinds of side resource the bot creates outside Postgres. Each one is
 * registered in the ledger before it exists so the janitor can always find it.
 */
export type ResourceKind =
  | "workspace"
  | "worktree"
  | "tempdir"
  | "transcript"
  | "process"
  | "container"
  | "branch"
  | "cache";

/** Ledger lifecycle. `releasing` marks a removal in progress so a crash mid-delete is retried. */
export type ResourceState = "active" | "releasing" | "released";

/** Who a resource belongs to. When the owner is gone, the janitor may remove the resource. */
export interface ResourceOwner {
  readonly kind: "job" | "run" | "thread" | "host";
  /** Job id, agent run id, thread key or host name. */
  readonly id: string;
}

/** Input for registering a resource. */
export interface NewResource {
  readonly kind: ResourceKind;
  /** How to find it: a path, a process id, a container id, or `repo:branch`. */
  readonly locator: string;
  /** The host it lives on. A resource is only ever removed from its own host. */
  readonly host: string;
  readonly owner: ResourceOwner;
  /** After this time the janitor removes it whatever the owner's state. Omitted means owner-bound only. */
  readonly expiresAt?: Date;
}

/** A ledger row. */
export interface ResourceRecord extends NewResource {
  readonly id: string;
  readonly state: ResourceState;
  readonly createdAt: Date;
  readonly releasedAt: Date | null;
}

/**
 * The narrow part of the resource ledger that creators depend on.
 *
 * The rule it exists for: register before create, release in `finally`.
 * `register` resolves before the caller creates the resource, so a crash at
 * any point leaves a row the janitor can act on. The full store (listing,
 * sweeping, retention) extends this interface in the ledger module.
 */
export interface ResourceTracker {
  /** Records a resource that is about to be created. */
  register(resource: NewResource): Promise<ResourceRecord>;
  /** Marks a resource as released after it was removed. Idempotent. */
  release(resourceId: string): Promise<void>;
  /** Extends a time-to-live, for a resource reused on purpose. */
  extend(resourceId: string, expiresAt: Date): Promise<void>;
}
