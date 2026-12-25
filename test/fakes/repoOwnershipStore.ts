import { assertLeaseTtl } from "../../src/core/ownership.js";
import type { OwnershipClaim, RepoOwnership, RepoOwnershipStore } from "../../src/core/types.js";

/**
 * In-memory ownership store with the same observable behaviour as the
 * Postgres one; both run the shared contract suite. `now` is the store's
 * clock. `failNext` makes the next call reject, for fail-closed tests.
 */
export class FakeRepoOwnershipStore implements RepoOwnershipStore {
  private readonly rows = new Map<string, RepoOwnership>();
  private failures = 0;

  constructor(private readonly now: () => Date) {}

  /** Makes the next `times` calls reject, as an unreachable database would. */
  failNext(times = 1): void {
    this.failures += times;
  }

  claim(repoId: string, instanceId: string, ttlMs: number): Promise<OwnershipClaim> {
    return this.run(() => {
      FakeRepoOwnershipStore.check(repoId, instanceId);
      assertLeaseTtl(ttlMs);
      const at = this.now();
      const current = this.current(repoId, at);
      if (current !== null && current.instanceId !== instanceId) {
        return { held: false, owner: { ...current } };
      }
      const ownership: RepoOwnership = {
        repoId,
        instanceId,
        epoch: current?.epoch ?? (this.rows.get(repoId)?.epoch ?? 0) + 1,
        claimedAt: current?.claimedAt ?? at,
        expiresAt: new Date(at.getTime() + ttlMs),
      };
      this.rows.set(repoId, ownership);
      return { held: true, ownership: { ...ownership }, taken: current === null };
    });
  }

  renew(repoId: string, instanceId: string, ttlMs: number): Promise<boolean> {
    return this.run(() => {
      FakeRepoOwnershipStore.check(repoId, instanceId);
      assertLeaseTtl(ttlMs);
      const at = this.now();
      const current = this.current(repoId, at);
      if (current?.instanceId !== instanceId) return false;
      this.rows.set(repoId, { ...current, expiresAt: new Date(at.getTime() + ttlMs) });
      return true;
    });
  }

  release(repoId: string, instanceId: string): Promise<boolean> {
    return this.run(() => {
      const at = this.now();
      const current = this.current(repoId, at);
      if (current?.instanceId !== instanceId) return false;
      // Kept, expired: the next holder's epoch must be higher than this one's.
      this.rows.set(repoId, { ...current, expiresAt: at });
      return true;
    });
  }

  owner(repoId: string): Promise<RepoOwnership | null> {
    return this.run(() => {
      const current = this.current(repoId, this.now());
      return current === null ? null : { ...current };
    });
  }

  private static check(repoId: string, instanceId: string): void {
    if (repoId === "" || instanceId === "") {
      throw new RangeError("ownership needs a repository id and an instance id");
    }
  }

  private current(repoId: string, at: Date): RepoOwnership | null {
    const row = this.rows.get(repoId);
    return row !== undefined && row.expiresAt.getTime() > at.getTime() ? row : null;
  }

  private run<T>(fn: () => T): Promise<T> {
    if (this.failures > 0) {
      this.failures -= 1;
      return Promise.reject(new Error("ownership store unavailable"));
    }
    try {
      return Promise.resolve(fn());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}
