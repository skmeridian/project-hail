import { configFor } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { Db } from "../../core/db.js";
import type { Clock, EffectLedger, Logger, ResourceTracker } from "../../core/types.js";
import { PgWorkLog } from "../../core/workLog.js";
import type { ForgeRegistry } from "../../forge/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import type { HandlerDeps } from "../../pipeline/handlers/deps.js";
import { measurePullRequest } from "../../pipeline/limits/measurePullRequest.js";
import { storeGovernor } from "../../pipeline/limits/storeGovernor.js";
import type { ThreadLimits } from "../../pipeline/limits/storeGovernor.js";
import type { StateStores } from "../../pipeline/stores/index.js";
import { MirrorCache } from "../../workspace/cache.js";
import type { Exec } from "../../workspace/exec.js";
import { NodeExec } from "../../workspace/exec.js";
import { GitRunner } from "../../workspace/git.js";
import { GitHost } from "../../workspace/hostGit.js";
import { KeyedLock } from "../../workspace/lock.js";
import { GitWorkspaceManager } from "../../workspace/manager.js";
import { resolveWorkRoot } from "../../workspace/paths.js";
import type { CommitIdentity, PushPolicy } from "../../workspace/types.js";
import { changeSource } from "./changeSource.js";
import { toLoopLimits } from "./limits.js";
import { toReviewStages } from "./review.js";

/** Measuring reads. Should anything ever try to push through its git host, this policy refuses every file. */
const PUSH_NOTHING: PushPolicy = {
  protectedPaths: ["**"],
  testPaths: [],
  lockfiles: [],
  maxFiles: 0,
  maxFileBytes: 0,
  maxChangedLines: 0,
};

/** What the composition root hands to {@link composeLoopGovernor}. Everything here exists already. */
export interface LoopGovernorInput {
  readonly config: HailConfig;
  /** The guarded hosts, the same objects the handlers get. */
  readonly forges: ForgeRegistry;
  readonly db: Db;
  /** From `createStateStores`: the same objects the handlers write to. */
  readonly stores: Pick<StateStores, "optIns" | "limitGrants" | "verdicts" | "steps">;
  /** The handlers' effect ledger. */
  readonly effects: EffectLedger;
  readonly tracker: ResourceTracker;
  readonly clock: Clock;
  readonly log: Logger;
  readonly hostname: string;
  /** The host's environment; the git runner picks its own allowlist from it. */
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  /** See `commitIdentity`. Measuring makes no commit; the git host requires one. */
  readonly identity: CommitIdentity;
  /** Where working trees live. Must exist. */
  readonly workRoot: string;
  /** Where the host's git directories live; outside `workRoot`. Must exist. */
  readonly hostRoot: string;
  /** Replaces the process boundary git runs through. Tests only. */
  readonly exec?: Exec;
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

/**
 * The loop governor of a running worker: `storeGovernor` over the Postgres
 * stores, measuring each change in a checkout of the host's own.
 *
 * Invariants:
 * - It reads the stores the handlers write. Given others it would count
 *   nothing and stop nothing.
 * - Every question measures the change afresh, in an ephemeral checkout that
 *   is registered, holds no agent and is released with the answer.
 * - It throws rather than guess: a failed read, a change that cannot be
 *   measured and an unknown repository all start no round.
 *
 * @throws when a root does not exist or one lies inside the other.
 */
export async function composeLoopGovernor(
  input: LoopGovernorInput,
): Promise<HandlerDeps["loopGovernor"]> {
  const { config, forges, stores, tracker, clock, log } = input;
  const git = new GitRunner({ exec: input.exec ?? new NodeExec(), hostEnv: input.hostEnv });
  // Neither the shared cache nor a kept checkout is used, so nothing ever asks for a lock.
  const lock = new KeyedLock(() => Promise.reject(new Error("no cross-process lock is composed")));
  const layout = await resolveWorkRoot(input.workRoot, input.hostRoot);
  const parts = { git, layout, lock, tracker, clock, log, host: input.hostname };
  const cache = new MirrorCache({ ...parts, policy: { enabled: false, maxAgeMs: 0, ttlMs: 0 } });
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
  return storeGovernor({
    limitsFor: (threadKey) => threadLimits(config, forges.defaultForgeId, threadKey),
    verdicts: stores.verdicts,
    steps: stores.steps,
    effects: input.effects,
    optIns: stores.optIns,
    workLog: new PgWorkLog(input.db),
    grants: stores.limitGrants,
    measure: (question, limits) => measurePullRequest(source, question, limits.size, log),
    clock,
    log,
  });
}
