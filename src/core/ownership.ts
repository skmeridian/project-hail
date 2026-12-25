/**
 * Repository ownership: the pure decision whether this instance may act on a
 * repository, and the thin shells that read and hold the lease.
 *
 * Invariant protected here: an instance acts on a repository only while the
 * ownership table names it as the holder. Anything short of that answer (no
 * holder, another holder, a store that could not be read, a repository that
 * is not configured, not routed here or off) is "no".
 */
import type { Logger, RepoOwnership, RepoOwnershipStore } from "./types.js";

/** The parts of a repository reference the lease key is built from. Fits the forge `RepoRef`. */
export interface OwnedRepo {
  readonly slug: string;
  /** The forge's immutable repository id, where it reports one. */
  readonly id?: string;
}

/**
 * The lease key of a repository. It starts from the forge's base URL, not the
 * forge's name in a configuration file, because two instances may name the
 * same forge differently and must still contend for the same lease. The
 * immutable repository id is used when the forge reports one (it survives a
 * rename); otherwise the slug, with letter case folded.
 */
export function repoOwnershipId(forgeInstance: string, repo: OwnedRepo): string {
  const origin = forgeInstance.trim().toLowerCase().replace(/\/+$/u, "");
  const name = repo.id === undefined ? `slug:${repo.slug.toLowerCase()}` : `id:${repo.id}`;
  return `${origin}#${name}`;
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
  | "not-routed-here"
  | "off"
  | "ownership-unreadable"
  | "unclaimed"
  | "owned-by-another-instance";

/** The answer of {@link mayActOn}. `mode` is passed on to the forge write guard. */
export type OwnershipDecision =
  | { readonly allowed: true; readonly mode: "live" | "shadow" }
  | { readonly allowed: false; readonly reason: OwnershipRefusal };

/**
 * Whether this instance may do work for a repository. Pure, and it fails
 * closed: the only way to `allowed: true` is a repository that is listed,
 * routed to this instance, not off, and whose lease was read and names this
 * instance for exactly this repository. Shadow mode needs the lease too: it
 * writes nothing to the forge but it does write Hail's own state.
 *
 * `ownership` must be a fresh read; the lease can be lost at any time, so the
 * question is asked again before every side effect, like consent.
 */
export function mayActOn(
  repoId: string,
  ownership: OwnershipReading,
  config: OwnershipConfig,
): OwnershipDecision {
  const repo = config.repo;
  if (repo === undefined) return { allowed: false, reason: "not-listed" };
  if (!repo.owned) return { allowed: false, reason: "not-routed-here" };
  if (repo.mode !== "live" && repo.mode !== "shadow") return { allowed: false, reason: "off" };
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
  return { allowed: true, mode: repo.mode };
}

/** Reads the current holder. Never throws: a failed read is `readable: false`, which {@link mayActOn} refuses. */
export async function readOwnership(
  store: Pick<RepoOwnershipStore, "owner">,
  repoId: string,
): Promise<OwnershipReading> {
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
  instance: { readonly instanceId: string; readonly ttlMs: number },
  log: Logger,
): Promise<Map<string, HoldResult>> {
  const results = new Map<string, HoldResult>();
  for (const repoId of repoIds) {
    try {
      const claim = await store.claim(repoId, instance.instanceId, instance.ttlMs);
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
