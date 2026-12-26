import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { Db } from "../../core/db.js";
import type { Clock, EffectLedger, Logger, ResourceTracker } from "../../core/types.js";
import { TransientError } from "../../core/types.js";
import { PgWorkLog } from "../../core/workLog.js";
import type { ForgeRegistry } from "../../forge/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import type { HandlerDeps } from "../../pipeline/handlers/deps.js";
import type { FixTotalsDeps } from "../../pipeline/limits/fixGrowth.js";
import { measurePullRequest } from "../../pipeline/limits/measurePullRequest.js";
import { storeGovernor } from "../../pipeline/limits/storeGovernor.js";
import type { ThreadLimits } from "../../pipeline/limits/storeGovernor.js";
import { sizeReader } from "../../pipeline/limits/storedSize.js";
import type { BaseTip, SizeReaderDeps } from "../../pipeline/limits/storedSize.js";
import { shadowStateOf } from "../../pipeline/stores/index.js";
import type { StateStores } from "../../pipeline/stores/index.js";
import { MirrorCache } from "../../workspace/cache.js";
import type { Exec } from "../../workspace/exec.js";
import { NodeExec } from "../../workspace/exec.js";
import { GitRunner } from "../../workspace/git.js";
import { GitHost } from "../../workspace/hostGit.js";
import type { AdvisoryLock } from "../../workspace/lock.js";
import { KeyedLock } from "../../workspace/lock.js";
import { GitWorkspaceManager } from "../../workspace/manager.js";
import { resolveWorkRoot } from "../../workspace/paths.js";
import type { CachePolicy, CommitIdentity, PushPolicy } from "../../workspace/types.js";
import { changeSource } from "./changeSource.js";
import { toLoopLimits } from "./limits.js";
import { toReviewStages } from "./review.js";

/** Measuring reads. Should anything ever try to push through its git host, this policy refuses every file. */
const PUSH_NOTHING: PushPolicy = {
  protectedPaths: ["**"],
  testPaths: [],
  harnessPaths: [],
  lockfiles: [],
  maxFiles: 0,
  maxFileBytes: 0,
  maxChangedLines: 0,
};

/** What measuring a change takes: git, and room for a checkout. */
export interface MeasuringInput {
  readonly tracker: ResourceTracker;
  readonly hostname: string;
  /** The host's environment; the git runner picks its own allowlist from it. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  /** See `commitIdentity`. Measuring makes no commit; the git host requires one. */
  readonly identity: CommitIdentity;
  /** Where working trees live. Must exist. */
  readonly workRoot: string;
  /** Where the host's git directories live; outside `workRoot`. Must exist. */
  readonly hostRoot: string;
  /**
   * The object cache of `composeCheckouts`, with the lock it needs. The job's
   * own checkout then finds the objects that measuring fetched. Absent: both
   * fetch from the remote.
   */
  readonly shared?: { readonly lock: AdvisoryLock; readonly cache: CachePolicy };
  /** Replaces the process boundary git runs through. Tests only. */
  readonly exec?: Exec;
}

/** What the composition root hands to {@link composeLoopGovernor}. Everything here exists already. */
export interface LoopGovernorInput {
  readonly config: HailConfig;
  /** The guarded hosts, the same objects the handlers get. */
  readonly forges: ForgeRegistry;
  readonly db: Db;
  /** From `createStateStores`: the same objects the handlers write to. */
  readonly stores: Pick<StateStores, "optIns" | "limitGrants" | "verdicts" | "steps" | "conflicts">;
  /** The handlers' effect ledger. */
  readonly effects: EffectLedger;
  readonly clock: Clock;
  readonly log: Logger;
  /** Only for a worker with the `workspace` capability. Absent: nothing is measured, stored sizes are read. */
  readonly measuring?: MeasuringInput;
}

/**
 * The limits of the repository a thread belongs to, from configuration only.
 *
 * @throws when the thread's repository is not configured on that forge: the
 * governor then gives no answer and no round starts.
 */
export function threadLimits(
  config: HailConfig,
  defaultForgeId: string,
  threadKey: string,
): ThreadLimits {
  const repo = prRefFromThreadKey(threadKey, defaultForgeId)?.repo;
  const found = repo === undefined ? undefined : configFor(config, repo.slug);
  const stages = repo === undefined ? undefined : toReviewStages(config, repo.slug);
  if (found === undefined || stages === undefined || found.forge !== repo?.forgeId) {
    throw new Error("the thread's repository is not configured, so it has no limits");
  }
  return {
    limits: toLoopLimits(found),
    blockingSeverities: found.review.blocking_severities,
    stages: { internal: stages.internal, external: stages.external },
    checksConfigured: found.checks.commands.length > 0,
  };
}

/** What the governor learns from a checkout of the host's own: the size of the change, and which commits it has. */
async function composeMeasure(
  { forges, clock, log }: Pick<LoopGovernorInput, "forges" | "clock" | "log">,
  input: MeasuringInput,
): Promise<
  Pick<Required<SizeReaderDeps>, "measure"> & Pick<Required<FixTotalsDeps>, "isOnCodeHost">
> {
  const { shared, tracker } = input;
  const git = new GitRunner({ exec: input.exec ?? new NodeExec(), hostEnv: input.hostEnv });
  const lock = new KeyedLock(
    shared?.lock ?? (() => Promise.reject(new Error("no cross-process lock is composed"))),
  );
  const layout = await resolveWorkRoot(input.workRoot, input.hostRoot);
  const parts = { git, layout, lock, tracker, clock, log, host: input.hostname };
  const cache = new MirrorCache({
    ...parts,
    policy: shared?.cache ?? { enabled: false, maxAgeMs: 0, ttlMs: 0 },
  });
  const source = changeSource({
    forges,
    workspaces: new GitWorkspaceManager({ ...parts, cache, policy: { mode: "ephemeral" } }),
    hostGit: new GitHost({
      ...{ git, log, identity: input.identity },
      lockfiles: [],
      pushPolicy: PUSH_NOTHING,
    }),
    git,
    clock,
  });
  return {
    measure: (question, limits) => measurePullRequest(source, question, limits.size, log),
    isOnCodeHost: (threadKey, commit) => source.isOnCodeHost(threadKey, commit),
  };
}

/**
 * The loop governor of a running worker: `storeGovernor` over the Postgres
 * stores, with sizes from `sizeReader`.
 *
 * Invariants:
 * - It reads the stores the handlers write. Given others it would count
 *   nothing and stop nothing.
 * - Without `measuring` it starts no process and touches no disk, so a worker
 *   for short jobs can compose it. It answers what the router and the gate
 *   ask, and throws when a job wants to call a model for a change whose size
 *   nobody stored.
 * - With `measuring` a change is measured once per head and base tip, in an
 *   ephemeral checkout that is registered, holds no agent and is released
 *   with the answer.
 * - It throws rather than guess: a failed read, a change that cannot be
 *   measured and an unknown repository all start no round.
 *
 * @throws when a root does not exist or one lies inside the other.
 */
export async function composeLoopGovernor(
  input: LoopGovernorInput,
): Promise<HandlerDeps["loopGovernor"]> {
  const { config, forges, stores, effects, clock, log, measuring } = input;
  const { measure, isOnCodeHost } =
    measuring === undefined ? {} : await composeMeasure(input, measuring);
  const baseOf = async (threadKey: string): Promise<BaseTip> => {
    const pr = prRefFromThreadKey(threadKey, forges.defaultForgeId);
    if (pr === null) throw new Error("the thread key names no pull request");
    const host = forges.get(pr.repo.forgeId);
    const { baseBranch: branch } = await host.prs.get(pr);
    const sha = await host.repo.branchHead(pr.repo, branch);
    if (sha === null) throw new TransientError("the base branch does not exist");
    return { branch, sha };
  };
  return storeGovernor({
    limitsFor: (threadKey) => threadLimits(config, forges.defaultForgeId, threadKey),
    verdicts: stores.verdicts,
    steps: stores.steps,
    effects,
    isShadow: shadowStateOf(forges),
    ...(isOnCodeHost === undefined ? {} : { isOnCodeHost }),
    conflicts: stores.conflicts,
    optIns: stores.optIns,
    workLog: new PgWorkLog(input.db),
    grants: stores.limitGrants,
    measure: sizeReader({ effects, baseOf, ...(measure === undefined ? {} : { measure }) }),
    clock,
    log,
  });
}
