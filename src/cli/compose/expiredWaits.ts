import type { DecisionFence } from "../../core/decisionFence.js";
import type { OwnershipDecision } from "../../core/ownership.js";
import type { WaitStore } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";

/** How many waits one sweep hands over; the rest follow at the next one. */
const WAITS_PER_SWEEP = 100;

/** What {@link bindHeldRepos} needs. */
export interface HeldReposDeps {
  /** The fence the stores were built with. */
  readonly decisions: Pick<DecisionFence, "run" | "bind">;
  /** The repositories this instance serves. */
  readonly repos: readonly RepoRef[];
  readonly defaultForgeId: string;
  readonly instanceId: string;
  /** The ownership decision for a repository, read now. */
  readonly decide: (repo: RepoRef) => Promise<OwnershipDecision>;
  readonly leaseKeyOf: (repo: RepoRef) => string | null;
}

/** What {@link expiredWaitsSweep} is built from. */
export interface ExpiredWaitsDeps extends HeldReposDeps {
  readonly waits: Pick<WaitStore, "takeExpired">;
  readonly now: () => Date;
}

/**
 * Binds the leases of the repositories this instance holds right now to the
 * running piece of work, and answers which threads they cover. A write for
 * any other thread is refused.
 */
export async function bindHeldRepos(deps: HeldReposDeps): Promise<(threadKey: string) => boolean> {
  const { decisions, instanceId } = deps;
  const held: ((threadKey: string) => boolean)[] = [];
  for (const repo of deps.repos) {
    const decision = await deps.decide(repo);
    const repoId = deps.leaseKeyOf(repo);
    if (!decision.allowed || repoId === null) continue;
    const covers = (threadKey: string): boolean => {
      const of = prRefFromThreadKey(threadKey, deps.defaultForgeId)?.repo;
      return of?.slug === repo.slug && of.forgeId === repo.forgeId;
    };
    const { epoch, share } = decision;
    decisions.bind({ repoId, instanceId, epoch, share }, covers);
    held.push(covers);
  }
  return (threadKey) => held.some((covers) => covers(threadKey));
}

/**
 * Takes up the waits that ran out: each one becomes its follow-up job, or the
 * notice it names, and the function answers how many there were.
 *
 * Invariants:
 * - Only waits of repositories this instance holds right now are taken, under
 *   the lease read at the start of the sweep. The others stay for their owner.
 * - Removing a wait and queueing its job are one transaction, so a crash
 *   loses neither and no wait is taken twice, by however many workers.
 * - It decides nothing about the pull request. The queued job reads the
 *   state, the head, the consent and the answers afresh.
 * - It keeps no state, so any process that holds the lease may call it at any
 *   time, late or twice.
 */
export function expiredWaitsSweep(deps: ExpiredWaitsDeps): () => Promise<number> {
  return () =>
    deps.decisions.run(async () => {
      await bindHeldRepos(deps);
      return (await deps.waits.takeExpired(deps.now(), WAITS_PER_SWEEP)).length;
    });
}
