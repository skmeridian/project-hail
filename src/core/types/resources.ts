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
  | "cache"
  /** A git lock file (`index.lock`, `shallow.lock`) left in a clone; removed only when its owner is gone. */
  | "git-lock"
  /** A temporary credential or credential-helper file. Always has a short time-to-live. */
  | "credential-file"
  /** A review the bot started on the code host but has not submitted; the locator is `<threadKey>:<reviewId>`. */
  | "pending-review"
  /** A per-job home, temp or tool-cache directory that a child process was pointed at. */
  | "job-home";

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
  /**
   * Distinguishes this resource from an earlier or later one with the same
   * locator: a process start time for a pid, a random marker written into a
   * directory. The janitor removes a resource only when the generation it
   * finds matches, so a reused pid or path is never mistaken for the
   * registered one. Without it, a pid is never killed on the ledger's word alone.
   */
  readonly generation?: string;
  /**
   * The id of the row this resource needs. The janitor removes that one only
   * after this one is gone: a workspace after every process that runs in it.
   * Registering fails when that row is no longer active.
   */
  readonly dependsOn?: string;
  /** Small facts a later look at the row needs, such as {@link CHECKOUT_OF}. Never secrets. */
  readonly meta?: Readonly<Record<string, unknown>>;
}

/** In a checkout's `meta`: the key of the pull request it was made for. Both its halves count as one. */
export const CHECKOUT_OF = "checkoutOf";

/**
 * A resource that is about to exist but has no locator yet. A process has no
 * pid before it is spawned, so "register before create" needs two phases:
 * the intent is recorded first, the locator is attached after the spawn.
 */
export interface ResourceIntent extends Omit<NewResource, "locator" | "generation"> {
  /**
   * A per-run value the creator also stamps on the resource itself (an
   * environment tag on the child, or its working directory). If the creator
   * dies between the spawn and {@link TwoPhaseResourceTracker.attach}, the
   * janitor finds the child by this marker instead of by a pid it never learnt.
   */
  readonly marker: string;
}

/**
 * {@link ResourceTracker} with two-phase registration, for resources whose
 * locator is only known after creation (processes, containers).
 *
 * Invariant: no child is ever spawned without an intent row, and an intent
 * without a locator is still something the janitor can find and remove.
 */
export interface TwoPhaseResourceTracker extends ResourceTracker {
  /** Records the intent. The returned record has an empty `locator` and the `marker`. */
  registerIntent(intent: ResourceIntent): Promise<ResourceRecord>;
  /** Attaches the locator (a pid) and its generation (the process start time) once known. Idempotent. */
  attach(resourceId: string, locator: string, generation: string): Promise<void>;
}

/** A ledger row. */
export interface ResourceRecord extends Omit<NewResource, "dependsOn"> {
  readonly id: string;
  readonly state: ResourceState;
  readonly dependsOn?: string | null;
  /** Set for a resource registered as a {@link ResourceIntent}; `locator` is empty until attached. */
  readonly marker?: string;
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
  /**
   * Extends a time-to-live, for a resource reused on purpose. This counts as a
   * use. False when the resource is no longer active: do not use it.
   */
  extend(resourceId: string, expiresAt: Date): Promise<boolean>;
  /** Whether a row that is not released depends on this one: a process may still write to a checkout. */
  isNeeded(resourceId: string): Promise<boolean>;
}
