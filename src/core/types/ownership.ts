/**
 * One row of the ownership table: which Hail instance may act on a
 * repository, and until when. Times are the store's clock, never a host's.
 */
export interface RepoOwnership {
  /** The repository, as built by `repoOwnershipId`. Opaque to the store. */
  readonly repoId: string;
  /** The instance that holds the lease. */
  readonly instanceId: string;
  /**
   * The fencing epoch: a positive whole number that goes up each time the
   * lease is newly taken and stays the same while it is extended. Never
   * reused for a repository, not even after a release.
   */
  readonly epoch: number;
  /** When this instance first took the lease; unchanged by renewals. */
  readonly claimedAt: Date;
  /** The lease is void from this moment unless renewed. */
  readonly expiresAt: Date;
}

/** The holder and epoch a piece of work was decided under. A write is refused once either changed. */
export type OwnershipFence = Pick<RepoOwnership, "repoId" | "instanceId" | "epoch">;

/**
 * Result of {@link RepoOwnershipStore.claim}. `held: false` names the current
 * holder, or null when the holder let go between the refusal and the read
 * (the caller simply tries again later).
 */
export type OwnershipClaim =
  | {
      readonly held: true;
      readonly ownership: RepoOwnership;
      /** True when this call took the lease; false when it extended one the caller already held. */
      readonly taken: boolean;
    }
  | { readonly held: false; readonly owner: RepoOwnership | null };

/**
 * The ownership lease: at most one Hail instance acts on a repository at a
 * time, even when two instances are configured for it by mistake or during a
 * migration between hosts.
 *
 * Invariants every implementation keeps:
 * - A repository has at most one unexpired holder. `claim` is one atomic
 *   statement, so of any number of simultaneous claims exactly one is `held`.
 * - A lease is taken from another instance only after it expired. Nothing
 *   an instance does can shorten another instance's lease.
 * - Every newly taken lease has a higher epoch than any earlier lease of that
 *   repository, so work decided under an earlier lease can be told apart.
 * - `renew` and `release` are fenced by instance id: they change nothing and
 *   answer false when the caller is not the holder.
 * - Expiry is judged by the store's own clock, so hosts with different
 *   clocks agree on who holds a lease.
 * - `ttlMs` must be a positive whole number of milliseconds; anything else
 *   throws `RangeError` and changes nothing.
 */
export interface RepoOwnershipStore {
  /**
   * Takes the lease when the repository has no unexpired holder, and extends
   * it when the caller already holds it.
   */
  claim(repoId: string, instanceId: string, ttlMs: number): Promise<OwnershipClaim>;
  /**
   * Extends the caller's lease to `ttlMs` from now. @returns false when the
   * caller is not the holder; it must then stop acting on the repository.
   */
  renew(repoId: string, instanceId: string, ttlMs: number): Promise<boolean>;
  /** Gives the lease up so another instance need not wait for expiry. @returns false when the caller did not hold it. */
  release(repoId: string, instanceId: string): Promise<boolean>;
  /** The unexpired holder, or null. Throws when the store cannot be read; a caller treats that as "not mine". */
  owner(repoId: string): Promise<RepoOwnership | null>;
}
