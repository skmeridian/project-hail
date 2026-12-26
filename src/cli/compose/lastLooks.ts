import type { OwnershipDecision } from "../../core/ownership.js";
import type { EffectLedger, Job } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import { liveKeyOf } from "../../pipeline/handlers/effect.js";
import { MERGE_EFFECT } from "../../pipeline/handlers/mergeIo.js";
import { mayHaveEntry } from "../../pipeline/handlers/queueEntry.js";
import { QUEUE_NOT_LEFT } from "../../pipeline/handlers/queueStop.js";
import { ownershipAtStart, ownershipOf } from "./handlerDeps.js";
import type { OwnershipInput } from "./handlerDeps.js";
import type { JobModes } from "./jobModes.js";

/** What a job must be to run once more for a repository that the configuration file gave up. */
export type LastLook = (job: Pick<Job, "kind" | "payload" | "threadKey">) => Promise<boolean>;

/**
 * The jobs that end what Hail started in a repository it is told to leave
 * (ADR 0012): the look at a merge-queue entry that Hail's records still
 * follow, and the notice that such an entry could not be taken out.
 *
 * Invariant: any other job, and either of these once no entry is followed at
 * its commit, is not one. So this ends by itself when the entry is gone.
 */
export function lastLookOf(effects: Pick<EffectLedger, "get">): LastLook {
  return async ({ kind, payload, threadKey }) => {
    const { headSha: head, reason } = payload;
    if (kind !== "run.merge" && !(kind === "run.notice" && reason === QUEUE_NOT_LEFT)) return false;
    if (typeof head !== "string" || head === "") return false;
    const key = await liveKeyOf({ effects }, { threadKey, kind: MERGE_EFFECT, key: head });
    return mayHaveEntry(await effects.get(threadKey, MERGE_EFFECT, key));
  };
}

/** The answers that say: this worker does not serve the repository. */
const NOT_SERVED_HERE: readonly string[] = ["dropped", "not-listed", "off"];

/**
 * The worker's question before a job: {@link ownershipOf}, except that
 * - a job of a repository this worker does not serve is not its to end while
 *   another worker or instance looks after the repository, and
 * - a last look at a repository the file gave up needs only the lease.
 */
export function decideForJob(
  input: OwnershipInput,
  modes: Pick<JobModes, "gaveUp">,
  isLastLook: LastLook,
  servedElsewhere: (repo: RepoRef) => Promise<boolean>,
): (repo: RepoRef, job: Job) => Promise<OwnershipDecision> {
  return async (repo, job) => {
    const decision = await ownershipOf(input, repo);
    if (decision.allowed || !NOT_SERVED_HERE.includes(decision.reason)) return decision;
    if (await servedElsewhere(repo)) return { allowed: false, reason: "served-by-another-worker" };
    if (!modes.gaveUp(repo) || !(await isLastLook(job))) return decision;
    return ownershipAtStart(input, repo);
  };
}
