/**
 * Repository ownership: the pure decision whether this instance may act on a
 * repository, and the thin shells that read and hold the lease.
 *
 * Invariant protected here: an instance acts on a repository only while the
 * ownership table names it as the holder. Anything short of that answer (no
 * holder, another holder, a store that could not be read, a repository that
 * is not configured, not routed here or off) is "no".
 */
import type { Logger, OwnershipShare, RepoOwnership, RepoOwnershipStore } from "./types.js";

/** The part of a repository reference the lease key is built from. Fits the forge `RepoRef`. */
export interface OwnedRepo {
  /** The forge's immutable repository id, where it reports one. */
  readonly id?: string;
}

/**
 * The lease key of a repository. It starts from the forge's base URL, not the
 * forge's name in a configuration file, because two instances may name the
 * same forge differently and must still contend for the same lease.
 *
 * Null when the immutable repository id is not known: such a repository
 * cannot be owned, and {@link mayActOn} refuses it. The slug is no substitute.
 * It changes on a rename and can be given to another repository, and an
 * instance that knows the id and one that does not would hold two leases on
 * one repository.
 */
export function repoOwnershipId(forgeInstance: string, repo: OwnedRepo): string | null {
  const origin = forgeInstance.trim().toLowerCase().replace(/\/+$/u, "");
  const id = repo.id?.trim() ?? "";
  return id === "" ? null : `${origin}#id:${id}`;
}

/** The immutable repository id in a lease key made by {@link repoOwnershipId}; empty when it holds none. */
export function repoIdOfLease(leaseKey: string): string {
  const at = leaseKey.lastIndexOf("#id:");
  return at === -1 ? "" : leaseKey.slice(at + "#id:".length);
}

/** What a read of the ownership table said. `readable: false` when the read failed for any reason. */
export type OwnershipReading =
  { readonly readable: true; readonly owner: RepoOwnership | null } | { readonly readable: false };

/** What {@link mayActOn} needs to know about this instance and its configuration for the repository. */
export interface OwnershipConfig {
  /** This instance's id; the same string it claims leases with. */
  readonly instanceId: string;
  /**
   * The resolved configuration of the repository (`mode` and `owned` of the
   * repository's entry), or undefined when it is not listed.
   */
  readonly repo: { readonly mode: "live" | "shadow" | "off"; readonly owned: boolean } | undefined;
}

/** Why an instance may not act on a repository. */
export type OwnershipRefusal =
  | "not-listed"
  /** Served when this process started; its configuration file no longer lists it, or switches it off. */
  | "dropped"
  | "not-routed-here"
  | "off"
  | "no-stable-id"
  | "ownership-unreadable"
  | "unclaimed"
  | "lease-lapsed"
  | "owned-by-another-instance"
  | "served-by-another-worker";

/**
 * The answer of {@link mayActOn}. `mode` is passed on to the forge write
 * guard; `epoch` and `share` are the lease the answer was read under, which
 * every write decided on it must still find in force.
 */
export type OwnershipDecision =
  | {
      readonly allowed: true;
      readonly mode: "live" | "shadow";
      readonly epoch: number;
      readonly share: OwnershipShare;
    }
  | { readonly allowed: false; readonly reason: OwnershipRefusal };

/**
 * Whether this instance may do work for a repository. Pure, and it fails
 * closed: the only way to `allowed: true` is a repository that is listed,
 * routed to this instance, not off, and whose lease was read and names this
 * instance for exactly this repository, with a live share of this process. Shadow mode needs the lease too: it
 * writes nothing to the forge but it does write Hail's own state.
 *
 * `ownership` must be a fresh read; the lease can be lost at any time, so the
 * question is asked again before every side effect, like consent.
 */
export function mayActOn(
  repoId: string | null,
  ownership: OwnershipReading,
  config: OwnershipConfig,
): OwnershipDecision {
  const repo = config.repo;
  if (repo === undefined) return { allowed: false, reason: "not-listed" };
  if (!repo.owned) return { allowed: false, reason: "not-routed-here" };
  if (repo.mode !== "live" && repo.mode !== "shadow") return { allowed: false, reason: "off" };
  if (repoId === null) return { allowed: false, reason: "no-stable-id" };
  if (!ownership.readable) return { allowed: false, reason: "ownership-unreadable" };
  const owner = ownership.owner;
  if (owner === null) return { allowed: false, reason: "unclaimed" };
  if (
    config.instanceId === "" ||
    owner.instanceId !== config.instanceId ||
    owner.repoId !== repoId
  ) {
    return { allowed: false, reason: "owned-by-another-instance" };
  }
  if (owner.share === null) return { allowed: false, reason: "lease-lapsed" };
  return { allowed: true, mode: repo.mode, epoch: owner.epoch, share: owner.share };
}

/**
 * Reads the current holder. Never throws: a failed read is `readable: false`,
 * which {@link mayActOn} refuses. A repository without a stable id has no
 * lease to read and reads as unowned.
 */
export async function readOwnership(
  store: Pick<RepoOwnershipStore, "owner">,
  repoId: string | null,
): Promise<OwnershipReading> {
  if (repoId === null) return { readable: true, owner: null };
  try {
    return { readable: true, owner: await store.owner(repoId) };
  } catch {
    return { readable: false };
  }
}

/** The state of one lease after {@link holdOwnership}. */
export type HoldResult = "held" | "taken" | "denied" | "unreadable";

/**
 * Claims or extends this instance's lease on each repository. Safe to run
 * late, twice or concurrently, so it belongs in a `hail tick` task and at
 * worker start; it keeps no state between calls. `claim` extends a lease the
 * caller already holds, so one statement per repository covers both cases.
 *
 * Logs `ownership.claimed` when a lease is newly taken, `ownership.denied`
 * when another instance holds it and `ownership.unreadable` when the store
 * failed. A repository that is not `held` or `taken` must not be acted on.
 */
export async function holdOwnership(
  store: Pick<RepoOwnershipStore, "claim">,
  repoIds: readonly string[],
  instance: { readonly instanceId: string; readonly ttlMs: number; readonly ending?: boolean },
  log: Logger,
): Promise<Map<string, HoldResult>> {
  const results = new Map<string, HoldResult>();
  for (const repoId of repoIds) {
    try {
      const claim = await store.claim(repoId, instance.instanceId, instance.ttlMs, instance);
      if (!claim.held) {
        results.set(repoId, "denied");
        log.event("ownership.denied", { repoId, owner: claim.owner?.instanceId ?? null });
        continue;
      }
      results.set(repoId, claim.taken ? "taken" : "held");
      if (claim.taken) log.event("ownership.claimed", { repoId, instanceId: instance.instanceId });
    } catch (error) {
      if (error instanceof RangeError) throw error;
      results.set(repoId, "unreadable");
      log.event("ownership.unreadable", { repoId });
    }
  }
  return results;
}

/** Rejects a lease length that is not a positive whole number of milliseconds. Shared by every store. */
export function assertLeaseTtl(ttlMs: number): void {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError("ownership lease ttl must be a positive whole number of milliseconds");
  }
}
