import { assertLeaseTtl } from "../../src/core/ownership.js";
import type {
  OwnershipClaim,
  RepoOwnership,
  RepoOwnershipStore,
  ShareOptions,
} from "../../src/core/types.js";

interface Share {
  readonly since: string;
  readonly until: Date;
  readonly ending: boolean;
}
type Row = Omit<RepoOwnership, "share"> & { readonly shares: ReadonlyMap<string, Share> };

const latest = (dates: readonly Date[]): Date =>
  new Date(Math.max(...dates.map((date) => date.getTime())));

/**
 * In-memory ownership store with the same observable behaviour as the
 * Postgres one; both run the shared contract suite. `now` is the store's
 * clock. `failNext` makes the next call reject, for fail-closed tests.
 */
export class FakeRepoOwnershipStore implements RepoOwnershipStore {
  private rows = new Map<string, Row>();
  private failures = 0;
  private claims = 0;

  constructor(
    private readonly now: () => Date,
    private readonly process = "process-1",
  ) {}

  /** The store of another process over the same rows. */
  sibling(process: string): FakeRepoOwnershipStore {
    const other = new FakeRepoOwnershipStore(this.now, process);
    other.rows = this.rows;
    return other;
  }

  /** Makes the next `times` calls reject, as an unreachable database would. */
  failNext(times = 1): void {
    this.failures += times;
  }

  claim(
    repoId: string,
    instanceId: string,
    ttlMs: number,
    share: ShareOptions = {},
  ): Promise<OwnershipClaim> {
    return this.run(() => {
      FakeRepoOwnershipStore.check(repoId, instanceId);
      assertLeaseTtl(ttlMs);
      const at = this.now();
      const current = this.current(repoId, at);
      if (current !== null && current.instanceId !== instanceId) {
        return { held: false, owner: this.seen(current, at) };
      }
      const until = new Date(at.getTime() + ttlMs);
      const shares = new Map(current?.shares ?? []);
      const since = this.live(current, at)?.since ?? `${this.process}/${String(++this.claims)}`;
      shares.set(this.process, { since, until, ending: share.ending === true });
      const row: Row = {
        ...{ repoId, instanceId, shares },
        epoch: current?.epoch ?? (this.rows.get(repoId)?.epoch ?? 0) + 1,
        claimedAt: current?.claimedAt ?? at,
        expiresAt: latest([until, ...(current === null ? [] : [current.expiresAt])]),
      };
      this.rows.set(repoId, row);
      return { held: true, ownership: this.seen(row, at), taken: current === null };
    });
  }

  renew(repoId: string, instanceId: string, ttlMs: number): Promise<boolean> {
    return this.run(() => {
      FakeRepoOwnershipStore.check(repoId, instanceId);
      assertLeaseTtl(ttlMs);
      const at = this.now();
      const current = this.current(repoId, at);
      const share = this.live(current, at);
      if (current?.instanceId !== instanceId || share === undefined) return false;
      const until = new Date(at.getTime() + ttlMs);
      const shares = new Map(current.shares).set(this.process, { ...share, until });
      this.rows.set(repoId, { ...current, shares, expiresAt: latest([current.expiresAt, until]) });
      return true;
    });
  }

  release(repoId: string, instanceId: string): Promise<boolean> {
    return this.run(() => {
      const at = this.now();
      const current = this.current(repoId, at);
      const shares = new Map(current?.shares ?? []);
      if (current?.instanceId !== instanceId || !shares.delete(this.process)) return false;
      const left = [...shares.values()].map(({ until }) => until);
      // Kept, expired: the next holder's epoch must be higher than this one's.
      this.rows.set(repoId, { ...current, shares, expiresAt: latest([at, ...left]) });
      return true;
    });
  }

  owner(repoId: string): Promise<RepoOwnership | null> {
    return this.run(() => {
      const current = this.current(repoId, this.now());
      return current === null ? null : this.seen(current, this.now());
    });
  }

  private static check(repoId: string, instanceId: string): void {
    if (repoId === "" || instanceId === "") {
      throw new RangeError("ownership needs a repository id and an instance id");
    }
  }

  private live(row: Row | null, at: Date): Share | undefined {
    const share = row?.shares.get(this.process);
    return share !== undefined && share.until.getTime() > at.getTime() ? share : undefined;
  }

  /** The row as this process reads it. */
  private seen(row: Row, at: Date): RepoOwnership {
    const { repoId, instanceId, epoch, claimedAt, expiresAt } = row;
    const share = this.live(row, at);
    return {
      ...{ repoId, instanceId, epoch, claimedAt, expiresAt },
      share: share === undefined ? null : { process: this.process, since: share.since },
    };
  }

  private current(repoId: string, at: Date): Row | null {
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
