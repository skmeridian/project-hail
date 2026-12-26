import type { HailConfig, RepoConfig } from "../../config/types.js";
import type { Queryable } from "../../core/db.js";
import { holdOwnership } from "../../core/ownership.js";
import type { Logger, RepoOwnershipStore } from "../../core/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import { listedRepo } from "./forges.js";
import { followedEntries, leftBehind } from "./queueLeftBehind.js";
import { repoIdentities } from "./repoIdentity.js";
import type { RepoIdentities } from "./repoIdentity.js";

/**
 * The repositories that this process does not serve and that may still have
 * an entry of Hail's in a merge queue. It has no part
 * in them, except that it may take these entries out (ADR 0012).
 */
export interface EndingRepos {
  readonly repos: readonly RepoRef[];
  readonly includes: (repo: RepoRef) => boolean;
  /** Its settings: its own while it is listed as off, else what holds for every repository. */
  readonly settingsOf: (repo: RepoRef) => RepoConfig | undefined;
  /** Replaces the list: another worker may have left entries since the start. */
  readonly set: (repos: readonly RepoRef[]) => void;
}

export const NONE_ENDING: EndingRepos = {
  repos: [],
  includes: () => false,
  settingsOf: () => undefined,
  set: () => undefined,
};

/** The repositories to end, from what Hail's records follow. */
export function endingFrom(config: HailConfig, first: readonly RepoRef[]): EndingRepos {
  const keyOf = ({ forgeId, slug }: RepoRef): string => `${forgeId} ${slug.toLowerCase()}`;
  let repos = first;
  const includes = (repo: RepoRef): boolean => repos.some((one) => keyOf(one) === keyOf(repo));
  return {
    get repos() {
      return repos;
    },
    set: (next) => {
      repos = next;
    },
    includes,
    settingsOf: (repo) => {
      if (!includes(repo)) return undefined;
      const { slug, forgeId: forge } = repo;
      return listedRepo(config, repo) ?? { ...config.unlisted, slug, forge };
    },
  };
}

/**
 * Reads which repositories a starting worker may have to end: every one that
 * its configuration has as off or does not list, with an entry on record, or
 * a request for one that got no answer, that a job still looks at. Who held a
 * repository last is asked only when its lease is taken ({@link endingLeases}).
 */
export async function readEnding(db: Queryable, config: HailConfig): Promise<EndingRepos> {
  const followed = await followedEntries(db, ["confirmed", "attempted"]);
  const looked = followed.filter((one) => one.looked !== false);
  const found = leftBehind(config, looked, []);
  return endingFrom(
    config,
    found.map(({ forgeId, repo }) => ({ forgeId, slug: repo })),
  );
}

/** The leases of the repositories a worker is ending. */
export interface EndingLeases {
  /** The lease key of a repository this worker is ending, or null. */
  readonly leaseKeyOf: RepoIdentities["leaseKeyOf"];
  readonly doubt: RepoIdentities["doubt"];
  /** The repositories whose last entries this worker takes out. */
  readonly taken: () => readonly RepoRef[];
  /** Takes the leases that are free at the start. Never throws. */
  readonly take: () => Promise<void>;
  /**
   * Extends the leases, gives back that of a repository with no entry left,
   * and takes one that the last worker to serve it left. Never throws.
   */
  readonly renew: () => Promise<void>;
  readonly release: () => Promise<void>;
}

/**
 * Invariants:
 * - Only a lease that this instance held last, and that nobody holds now, is
 *   taken. A repository missing from this file may be another instance's: its
 *   lease is free for a moment whenever that one restarts, and taking it then
 *   would empty that instance's queue and keep it from its work.
 * - After the start it is taken only once it was free for the length of a
 *   lease: the worker that serves the repository may only be restarting.
 * - The lease goes back as soon as nothing is on record any more, so another
 *   instance can take the repository over.
 */
export function endingLeases(
  ending: EndingRepos,
  deps: {
    readonly config: HailConfig;
    readonly db: Queryable;
    readonly forges: ForgeRegistry;
    readonly ownership: Pick<RepoOwnershipStore, "claim" | "release">;
    readonly lease: { readonly instanceId: string; readonly ttlMs: number };
    readonly agree: (name: string, leaseKey: string) => Promise<boolean>;
    readonly now: () => Date;
    readonly log: Logger;
  },
): EndingLeases {
  const { config, db, forges, ownership, lease, agree, now, log } = deps;
  const leaseToEnd = { ...lease, ending: true };
  /** Grows with `ending`; `identities` reads it each time. */
  const reachable: RepoRef[] = [];
  const reach = (): void => {
    const known = endingFrom(config, reachable);
    const added = ending.repos.filter((repo) => !known.includes(repo));
    reachable.push(...added.filter(({ forgeId }) => forges.ids().includes(forgeId)));
  };
  reach();
  const identities = repoIdentities(forges, reachable, log, now, agree);
  /** The lease key of each repository that was taken. */
  let taken = new Map<RepoRef, string>();
  const failed = (error: unknown): void => {
    log.event("ownership.renew-failed", { error: error instanceof Error ? error.name : "unknown" });
  };
  /** Whether this instance held it last and nobody has for `ms`. */
  const freeFor = async (key: string, ms: number): Promise<boolean> => {
    const { rows } = await db.query(
      `SELECT 1 FROM repo_ownership WHERE repo_id = $1 AND instance_id = $2
         AND expires_at <= now() - $3::double precision * interval '1 millisecond'`,
      [key, lease.instanceId, ms],
    );
    return rows.length > 0;
  };
  const takeFree = async (ms: number): Promise<void> => {
    for (const repo of reachable) {
      const key = identities.leaseKeyOf(repo);
      if (taken.has(repo) || !ending.includes(repo) || key === null) continue;
      if (!(await freeFor(key, ms))) continue;
      const result = (await holdOwnership(ownership, [key], leaseToEnd, log)).get(key);
      if (result === "held" || result === "taken") taken.set(repo, key);
    }
  };
  const giveBack = async (key: string): Promise<void> => {
    await ownership.release(key, lease.instanceId).catch(() => false);
  };
  return {
    leaseKeyOf: (repo) => {
      const key = identities.leaseKeyOf(repo);
      return key !== null && [...taken.values()].includes(key) ? key : null;
    },
    doubt: (repo) => {
      identities.doubt(repo);
    },
    taken: () => [...taken.keys()],
    async take() {
      try {
        await identities.resolve();
        await takeFree(0);
      } catch (error) {
        failed(error);
      }
    },
    async renew() {
      try {
        const left = await readEnding(db, config);
        ending.set(left.repos);
        reach();
        if (reachable.length === 0) return;
        await identities.resolve();
        const over = [...taken].filter(([repo]) => !left.includes(repo));
        taken = new Map([...taken].filter(([repo]) => left.includes(repo)));
        for (const [, key] of over) await giveBack(key);
        await holdOwnership(ownership, [...taken.values()], leaseToEnd, log);
        await takeFree(lease.ttlMs);
      } catch (error) {
        failed(error);
      }
    },
    async release() {
      for (const key of taken.values()) await giveBack(key);
    },
  };
}
