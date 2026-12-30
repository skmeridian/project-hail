import { PgAuditStore, PgCommandSpendStore } from "../../authz/pgStores.js";
import { unbuiltMergeProblems } from "../../config/checks/unbuiltMerge.js";
import { SERVES_NOTHING, workerStartProblems } from "../../config/checks/workerStart.js";
import { issueLines } from "../../config/errors.js";
import type { ConfigOrigin } from "../../config/load.js";
import type { HailConfig } from "../../config/types.js";
import type { Db, Queryable, SqlParam } from "../../core/db.js";
import { createPgBuildItemStore } from "../../core/buildItemsPg.js";
import { PgEffectLedger } from "../../core/effects.js";
import { createHandlerRegistry } from "../../core/handlers.js";
import { PgHoldStore } from "../../core/holds.js";
import { PgResourceStore } from "../../core/resourcesPg.js";
import { PgThreadStore } from "../../core/threads.js";
import { PgWaitStore } from "../../core/waits.js";
import { DecisionFence } from "../../core/decisionFence.js";
import { createMemoryGate } from "../../core/memoryGate.js";
import { systemMemoryProbe } from "../../core/memoryProbe.js";
import { holdOwnership, repoIdOfLease } from "../../core/ownership.js";
import type { HoldResult, OwnershipDecision } from "../../core/ownership.js";
import { createRepoOwnershipStore } from "../../core/ownershipPg.js";
import { PgJobStore } from "../../core/queue.js";
import { mayHaveForgotten } from "../../core/installation.js";
import { agreeToRepoId } from "../../core/repoAgreements.js";
import { PgRetryBudgetStore } from "../../core/retryBudgetStore.js";
import { PgRuntimeConfigStore } from "../../core/runtimeConfig.js";
import type {
  Handler,
  HandlerRegistry,
  JobKind,
  JobNeed,
  Logger,
  WorkerMode,
} from "../../core/types.js";
import { makeWorkerId, startWorker } from "../../core/worker.js";
import type { Worker, WorkerSummary } from "../../core/worker.js";
import { PgWorkerPresenceStore } from "../../core/workerPresence.js";
import { isThreadOf, prRefFromThreadKey } from "../../forge/types.js";
import type { ForgeRegistry, RepoRef } from "../../forge/types.js";
import type { RootProbe } from "../../workspace/preflight.js";
import type { HandlerDeps } from "../../pipeline/handlers/deps.js";
import { agentReviewReader } from "../../pipeline/handlers/externalAgentRecord.js";
import { gateDepsOf } from "../../pipeline/handlers/gateFacts.js";
import { registerHandlers } from "../../pipeline/handlers/registry.js";
import { PROMPT_FILES } from "../../pipeline/prompts.js";
import { createStateStores } from "../../pipeline/stores/index.js";
import { parseDuration } from "../../util/duration.js";
import { commitIdentity, readBundledPrompt } from "./agentStep.js";
import { composeBase, requireServed } from "./base.js";
import { endingLeases, readEnding } from "./endingRepos.js";
import { claimRoots, diskGateOf } from "./cleanup.js";
import { workerDueWork } from "./dueWork.js";
import { exhaustedNotice, failureNotice } from "./exhaustedNotice.js";
import { countJobs } from "./jobMetrics.js";
import { watchLostNotices } from "./lostNotice.js";
import { expiredWaitsSweep } from "./expiredWaits.js";
import { unstartedStepsSweep } from "./unstartedSteps.js";
import { composeHandlerDeps, ownershipOf } from "./handlerDeps.js";
import { composeMetrics } from "./metrics.js";
import { foreignReposReader } from "./foreignRepos.js";
import {
  claimKeyOf,
  toClaimLimits,
  toMemoryGate,
  toQueueLimits,
  toRetryPolicy,
  toWorkerCaps,
} from "./host.js";
import { ownedOrNotNow } from "./ownedJobs.js";
import { followStops } from "./configNow.js";
import { checkReadTokens } from "./readTokens.js";
import { doubtingFence, repoIdentities } from "./repoIdentity.js";
import { ComposeError } from "./runtime.js";
import { settingsFileOf } from "./scheduled.js";
import type { HostRuntime } from "./runtime.js";
import { composeScans } from "./scans.js";
import {
  assertGitVersion,
  assertRootIsolation,
  assertRunAs,
  liveSentence,
  liveWrites,
  servedRepos,
  warnSameTool,
  warnUncheckedFixes,
} from "./startChecks.js";
import { composeSteps } from "./steps.js";
import { composeGateStep } from "./gateStep.js";
import { decideForJob, lastLookOf } from "./lastLooks.js";
import { leftBehindWatch } from "./queueLeftBehind.js";
import { compareSharedSettings, sharedSettingsOf } from "./sharedSettings.js";
import { claimWindow } from "./timeLimit.js";
import type { ClaimWindow, TimeLimit } from "./timeLimit.js";
import { requestReserve } from "./requestReserve.js";
import { siteFields, siteRefusal } from "./siteConfig.js";
import type { FollowedSite } from "./siteConfig.js";
import { siteWatch } from "./siteWatch.js";
import { readSiteTree } from "../../core/siteTree.js";

/** How one worker process is asked to run. */
export interface ComposeWorkerOptions {
  readonly mode: WorkerMode;
  /** What people changed on the website, and whether it is in the configuration. Omitted: nobody looked. */
  readonly site?: FollowedSite;
  /** What this host offers; a worker claims only kinds whose needs it covers. Empty: short jobs only. */
  readonly capabilities: ReadonlySet<JobNeed>;
  /** Replaces the loop governor, for tests that bound nothing. Default: the one over the Postgres stores. */
  readonly loopGovernor?: HandlerDeps["loopGovernor"];
  /** The directory of the configuration file, which relative adapter files resolve against. Default: the working directory. */
  readonly configDir?: string;
  /** Where the configuration was read from. A repository taken out of that file is no longer served. Absent: not followed. */
  readonly configOrigin?: ConfigOrigin;
  /** The version of this build, as this process states it to the others. Default: `unknown`. */
  readonly version?: string;
  /** Postgres schema. Omitted: the role's default. */
  readonly schema?: string;
  /** Receives the loud, human-readable warnings (standard error). */
  readonly warn: (text: string) => void;
  /** The host ends this process after a time: claim only what still fits, then end. Default: no limit. */
  readonly timeLimit?: TimeLimit;
  /** After a stop request, in-flight jobs get this long before their signal is aborted. */
  readonly shutdownGraceMs?: number;
  /** Replaces the file-system probe of the root isolation check. Tests only need this seam; the default is the real one. */
  readonly rootProbe?: RootProbe;
  /** Replaces the call of `git --version` at start. Tests only need this seam; the default is the real one. */
  readonly gitVersion?: () => Promise<string>;
  /** Replaces `observability.metrics.port`, for a second process on the same host. */
  readonly metricsPort?: number;
}

/** The composed worker: everything built, nothing started. */
export interface ComposedWorker {
  /** The bundle the handlers run on. Exposed for inspection and tests. */
  readonly deps: HandlerDeps;
  readonly forges: ForgeRegistry;
  readonly jobs: PgJobStore;
  readonly db: Db;
  readonly log: Logger;
  /**
   * Takes the ownership leases, runs the worker in the composed mode until
   * it ends or a stop is requested, then releases the leases, sends the last
   * metrics and closes the database. Never leaves a timer or a connection open.
   */
  run(): Promise<WorkerSummary & { readonly failed: number }>;
  /** Closes the database without running. For a caller that composed and then decided not to run. */
  close(): Promise<void>;
}

/**
 * The authorization stores declare their own, wider database type (any value
 * as a parameter). They only ever pass text, numbers, booleans, dates and
 * null, which is what the driver accepts; this adapter states that once, at
 * the boundary, until the stores share the core database type.
 */
function loose(db: Queryable): {
  query(
    text: string,
    values: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }>;
} {
  return { query: (text, values) => db.query(text, values as readonly SqlParam[]) };
}

/** A registry whose handlers run inside `around`. */
function jobRegistry(around: (handler: Handler) => Handler): HandlerRegistry {
  const inner = createHandlerRegistry();
  return {
    register: (kind, handler) => {
      inner.register(kind, around(handler));
    },
    get: (kind) => inner.get(kind),
    kinds: () => inner.kinds(),
  };
}

/**
 * Builds the worker's whole dependency graph from a loaded configuration:
 * secrets, database, stores, guarded code hosts, handler bundle, handlers.
 * Nothing is started and no lease is taken until `run()`.
 *
 * Invariants:
 * - Every code host is wrapped by the write guard with the mode read from
 *   configuration at each write; nothing else holds an unwrapped host.
 * - Every credential (declared secrets, the database URL) is registered for
 *   redaction before the first log line that could carry it is written.
 * - It refuses rather than degrade: no instance id, no database URL, a state
 *   store that does not exist in this build, in-memory state for a live
 *   repository, a failed isolation check, a git that is too old and an uncomposed forge kind are
 *   all {@link ComposeError}s, raised before anything is claimed. Without a
 *   served repository it runs only to take out Hail's own merge-queue entries
 *   of the ones that were given up.
 * - No handler is replaced here: kinds without an implementation keep the
 *   registry's default, which fails with a notice (`run.*`) or ignores.
 *
 * @throws {ComposeError} with a message that names settings and never a value.
 */
export async function composeWorker(
  config: HailConfig,
  runtime: HostRuntime,
  options: ComposeWorkerOptions,
): Promise<ComposedWorker> {
  const { clock } = runtime;
  const now = (): Date => clock.now();
  const instanceId = config.routing.instance_id;
  const problems = [
    ...workerStartProblems(config, options.capabilities.has("agent")).filter(
      ({ message }) => message !== SERVES_NOTHING,
    ),
    ...unbuiltMergeProblems(config),
  ];
  if (problems.length > 0 || instanceId === undefined) {
    throw new ComposeError(`the configuration does not allow it\n${issueLines(problems)}`);
  }
  const served = servedRepos(config);
  const window =
    options.timeLimit === undefined
      ? undefined
      : claimWindow(config, options.capabilities, options.timeLimit);
  warnUncheckedFixes(config, options);
  warnSameTool(config, options);
  await assertGitVersion(runtime.env, options);
  await assertRootIsolation(config, options);
  await assertRunAs(config, {
    capabilities: options.capabilities,
    warn: options.warn,
    platform: runtime.platform,
    pid: runtime.pid,
    env: runtime.env,
    ...(options.configOrigin === undefined ? {} : { configOrigin: options.configOrigin }),
  });

  const { configOrigin: origin, warn } = options;
  const base = await composeBase(
    config,
    runtime,
    options,
    origin === undefined
      ? undefined
      : (logger) =>
          followStops(config, { origin, files: runtime.files, clock }, { log: logger, warn }),
    (opened) => readEnding(opened, config),
  );
  const { log, forges, modes, db, protect, secrets, ending } = base;
  const closeAndThrow = async (error: unknown): Promise<never> => {
    await db.close().catch(() => undefined);
    throw error;
  };
  if (ending.repos.length === 0) {
    await Promise.resolve(config).then(requireServed).catch(closeAndThrow);
  }
  const reporting = composeMetrics({
    ...{ config, clock, log, fetch: runtime.fetch, secrets: { read: base.readSecret } },
    ...{ command: "worker", staysUp: options.mode === "loop" },
    ...(options.metricsPort === undefined ? {} : { port: options.metricsPort }),
  });
  const { metrics } = reporting;

  const lostNotices = watchLostNotices({ log, metrics });
  const jobCounters = countJobs(metrics);
  const decisions = new DecisionFence();
  const doubt = (repo: RepoRef): void => {
    identities.doubt(repo);
    leases.doubt(repo);
  };
  const fence = doubtingFence(decisions.check, () => ({ doubt }), forges.defaultForgeId);
  const jobs = new PgJobStore(db, {
    fence,
    onExhausted: jobCounters.onExhausted(lostNotices.onExhausted(exhaustedNotice)),
    ...toQueueLimits(config),
  });
  // One name for this process in the job queue and in the ownership lease.
  const workerId = makeWorkerId(runtime.hostname, runtime.pid, now().getTime().toString(36));
  const ownership = createRepoOwnershipStore(db, workerId);
  const repos = served.map((slug) => ({
    forgeId: config.repos[slug]?.forge ?? config.default_forge,
    slug,
  }));
  const agree = (name: string, key: string): Promise<boolean> =>
    agreeToRepoId(db, name, key, `worker:${instanceId}`);
  const identities = repoIdentities(forges, repos, log, now, agree);
  const ttlMs = parseDuration(config.routing.lease_ttl);
  const lease = { instanceId, ttlMs };
  const leases = endingLeases(ending, {
    ...{ config, db, forges, ownership, lease, agree, now, log },
  });
  const leaseKeyOf = (repo: RepoRef): string | null =>
    identities.leaseKeyOf(repo) ?? leases.leaseKeyOf(repo);
  const noteHeld = (): void => {
    metrics.set("hail_repositories_held", identities.held());
  };
  const endingNow = (): readonly string[] => leases.taken().map(({ slug }) => slug);
  const leftBehind = leftBehindWatch(db, instanceId, log, endingNow, workerId);
  /** Takes or extends the leases. The share in one that the file gave up says so to the other workers. */
  const hold = async (): Promise<ReadonlyMap<string, HoldResult>> => {
    const given = new Set(
      repos.filter((repo) => modes.gaveUp(repo)).map((repo) => identities.leaseKeyOf(repo)),
    );
    const [ended, kept] = [true, false].map((is) =>
      identities.leaseKeys().filter((key) => given.has(key) === is),
    );
    await holdOwnership(ownership, ended ?? [], { ...lease, ending: true }, log);
    return holdOwnership(ownership, kept ?? [], lease, log);
  };
  /** Names what this worker gave up and somebody else still serves: a stop in one file is not a stop. */
  const sayStillServed = async (): Promise<void> => {
    const elsewhere = new Set(await foreign());
    for (const { slug, forgeId } of repos.filter((repo) => modes.gaveUp(repo))) {
      if (!elsewhere.has(claimKeyOf(config, slug, forgeId))) continue;
      log.event("repo.still-served.warn", {
        repo: slug,
        todo:
          "This worker stopped for the repository, and another worker or instance still served it then. " +
          "If that one has a configuration file of its own, change that file too.",
      });
    }
  };
  /** The configuration the leases were taken under; null while this worker holds none. */
  let heldUnder: HailConfig | null = null;
  const configNow = async (): Promise<HailConfig> => {
    const now = await modes.current.reread();
    if (heldUnder !== null && heldUnder !== now) {
      heldUnder = now;
      await hold();
      await sayStillServed().catch(() => undefined);
    }
    await leftBehind(now);
    return now;
  };
  const siteSettingsChanged =
    options.site === undefined
      ? undefined
      : siteWatch({ site: options.site, read: () => readSiteTree(db), clock, log });
  const foreign = foreignReposReader(db, {
    ...{ config, instanceId, workerId, ttlMs },
    leaseKeyOf: (repo) => identities.leaseKeyOf(repo),
    instanceOf: (id) => (forges.ids().includes(id) ? forges.get(id).instance : null),
    gaveUp: (repo) => modes.gaveUp(repo),
  });
  const ownershipInput = {
    ...{ config, configNow, ending, forges, ownership, instanceId },
    identities: { leaseKeyOf },
  };
  const decide = (repo: RepoRef): Promise<OwnershipDecision> => ownershipOf(ownershipInput, repo);
  const state = createStateStores(db, forges, fence);
  const looksFirst = await mayHaveForgotten(db, log).catch(closeAndThrow);
  const effects = new PgEffectLedger(db, { fence, looksFirst });
  const isLastLook = lastLookOf(effects);
  const { agentStep, loopGovernor } = await composeSteps({
    ...{ config, runtime, forges, db, log, metrics, protect, secrets, state, effects, fence },
    ...{ capabilities: options.capabilities, configDir: options.configDir ?? "." },
    configNow: () => modes.current.known(),
    ...(window === undefined ? {} : { anotherFixRoundFits: () => window.fits("run.fixer", now()) }),
  }).catch(closeAndThrow);
  if (options.capabilities.has("workspace")) {
    await claimRoots(config, db, log).catch(closeAndThrow);
  }
  const { root: workRoot, host_root: hostRoot } = config.workspace;
  const scans = await composeScans({
    ...{ config, db, fence, forges, clock, log },
    ...{ hostname: runtime.hostname, env: runtime.env, platform: runtime.platform },
    identity: commitIdentity(config),
    tracker: new PgResourceStore({
      query: (text, values) => db.query(text, values as readonly SqlParam[]),
    }),
    leaseKeyOf,
    shadowCommits: state.shadowCommits,
    // Only a worker that claims `run.scan` has a workspace; the others read what it stored.
    ...(options.capabilities.has("workspace") && workRoot !== undefined && hostRoot !== undefined
      ? { roots: { workRoot, hostRoot } }
      : {}),
  }).catch(closeAndThrow);
  const threadStore = new PgThreadStore(db, { fence });
  const waits = new PgWaitStore(db, { fence });
  const runtimeConfig = new PgRuntimeConfigStore(db);
  const reviewerTemplate = await readBundledPrompt(PROMPT_FILES.reviewer).catch(closeAndThrow);
  const deps: HandlerDeps = composeHandlerDeps({
    ...{ config, configNow, modes, ending },
    forges,
    stores: {
      jobs,
      audit: new PgAuditStore(loose(db)),
      commandSpend: new PgCommandSpendStore({
        ...loose(db),
        transaction: (fn) => db.transaction((tx) => fn(loose(tx))),
      }),
      threads: threadStore,
      effects,
      waits,
      holds: new PgHoldStore(db, { fence }),
      optIns: state.optIns,
      limitGrants: state.limitGrants,
      commandConsent: state.commandConsent,
      shadowDecisions: state.shadowDecisions,
      builds: createPgBuildItemStore(db),
    },
    ownership,
    identities: { leaseKeyOf },
    instanceId,
    clock,
    log,
    loopGovernor: options.loopGovernor ?? loopGovernor,
    agentStep,
    mergeStep: {
      ...composeGateStep({
        ...{ config, forges, db, effects, clock, log, scans, runtimeConfig, reviewerTemplate },
        ...{ registry: secrets, mergeLine: state.mergeLine },
      }),
      // Reads through the finished bundle, so only a job may call it.
      agentReviews: agentReviewReader(() => gateDepsOf(deps)),
    },
    metrics: {
      inc: (name, labels, value) => {
        metrics.inc(name, labels, value);
      },
    },
  });
  const registry = registerHandlers(
    deps,
    {},
    jobRegistry((handler) => modes.pinned(handler, isLastLook)),
  );

  const retryAfterMs = Math.max(1000, Math.floor(ttlMs / 3));
  const threads = deps.threads;
  let failed = 0;
  /** What no longer fits before the host ends this process. Said once for each kind. */
  const closing = (limited: ClaimWindow) => {
    let said = 0;
    return (): readonly JobKind[] => {
      const kinds = limited.excluded(now());
      if (kinds.length > said) log.event("worker.claim.closing", { kinds });
      said = kinds.length;
      return kinds;
    };
  };
  const held = {
    ...{ decisions, repos, instanceId, decide, now },
    defaultForgeId: forges.defaultForgeId,
    leaseKeyOf,
  };
  const takeExpired = expiredWaitsSweep({ ...held, waits });
  const presence = new PgWorkerPresenceStore(db);
  const announceUnstarted = unstartedStepsSweep({
    ...{ ...held, db, jobs, presence, log },
    within: {
      noWorkerMs: parseDuration(config.jobs.notify_no_worker_after),
      busyMs: parseDuration(config.jobs.notify_busy_after),
    },
  });

  return {
    deps,
    forges,
    jobs,
    db,
    log,
    close: () => db.close(),
    async run() {
      let renewal: { cancel(): void } | undefined;
      let removeStop: (() => void) | undefined;
      let released = false;
      let renewing: Promise<unknown> = Promise.resolve();
      try {
        await checkReadTokens(config, base.forgeDeps, options);
        reporting.start(db);
        // An unreadable lease is not "nothing to do": the worker does not start, and says why.
        if (served.length > 0) await identities.start();
        noteHeld();
        const first = await hold();
        heldUnder = modes.current.known();
        if ([...first.values()].includes("unreadable")) {
          throw new ComposeError("the repository ownership lease could not be read or taken");
        }
        await leases.take();
        await leftBehind(config);
        // What a person has to do is said by now.
        if (leases.taken().length === 0) requireServed(config);
        else if (served.length === 0) {
          warn(
            "WARNING: this worker serves no repository. It only takes out Hail's own merge-queue " +
              "entries of repositories that were switched off or removed.\n",
          );
        }
        // Renewal is a convenience, not a guard: every job and every write reads the lease again.
        const renew = (): void => {
          if (released) return;
          renewal = clock.setTimer(() => {
            if (released) return;
            renewing = identities
              .resolve()
              .then(noteHeld)
              // An idle worker reads its file here too, so that its shares say soon what it gave up.
              .then(configNow)
              .then(hold)
              .then(leases.renew)
              .catch((error: unknown) => {
                log.event("ownership.renew-failed", {
                  error: error instanceof Error ? error.name : "unknown",
                });
              })
              .then(renew);
          }, retryAfterMs);
        };
        renew();
        const diskGate = options.capabilities.has("workspace")
          ? diskGateOf({ config, db, log, clock, host: runtime.hostname })
          : undefined;
        let stops = 0;
        let stopWorker: Worker["stop"] = () => undefined;
        // The first request lets in-flight jobs finish; a second one interrupts them.
        const pass = (): void => {
          const logLost = runtime.logOutput?.logLost() ?? false;
          stopWorker(stops > 1 ? { abortInFlight: true, logLost } : {});
        };
        removeStop = runtime.onStop(() => {
          stops += 1;
          log.event("worker.stop-requested", { count: stops });
          pass();
        });
        // A worker whose log is broken from the start claims nothing: this line has failed by then.
        log.event("worker.starting", {
          mode: options.mode,
          ...(options.site === undefined ? {} : siteFields(options.site)),
        });
        if (options.site?.state === "refused") {
          log.event("config.site-refused.warn", siteRefusal(options.site));
        }
        for (const line of liveWrites(config)) {
          log.event("worker.live", { repo: line.repo, steps: [...line.steps] });
          warn(`${liveSentence(line)}\n`);
        }
        await runtime.logOutput?.settled();
        const outOfTime = window === undefined ? undefined : closing(window);
        const settings = sharedSettingsOf(config);
        let compared = false;
        const self = {
          settings: { general: { ...settings.general }, repos: { ...settings.repos } },
          ...{ workerId, instanceId, host: runtime.hostname, mode: options.mode },
          ...{ capabilities: options.capabilities, version: options.version ?? "unknown" },
        };
        const worker = await startWorker(
          {
            store: jobs,
            decisions,
            registry,
            clock,
            log,
            failureNotice,
            retryBudget: new PgRetryBudgetStore(db, { fence }),
            headReader: { headOf: async (key) => (await threads.get(key))?.headSha ?? null },
            runtimeConfig,
            claimLimits: { configured: toClaimLimits(config), store: runtimeConfig },
            excludeRepos: foreign,
            holdLongClaims: createMemoryGate(systemMemoryProbe(), toMemoryGate(config)),
            // A full disk and the end of the time are asked together: either leaves a kind in the queue.
            excludeKinds: async () => [...((await diskGate?.()) ?? []), ...(outOfTime?.() ?? [])],
            preflight: ownedOrNotNow({
              defaultForgeId: forges.defaultForgeId,
              decide: decideForJob(ownershipInput, modes, isLastLook, async ({ forgeId, slug }) =>
                (await foreign()).includes(claimKeyOf(config, slug, forgeId)),
              ),
              onOwned: async ({ job }, repo, { epoch, share }) => {
                const repoId = leaseKeyOf(repo);
                if (repoId === null) return;
                const { defaultForgeId } = forges;
                const pr = prRefFromThreadKey(job.threadKey, defaultForgeId);
                // A job about the whole repository may write for its pull requests, under the same lease.
                const covers = (key: string): boolean =>
                  key === job.threadKey || (pr === null && isThreadOf(repo, key, defaultForgeId));
                decisions.bind({ repoId, instanceId, epoch, share }, covers);
                if (pr === null) return;
                const id = repoIdOfLease(repoId);
                await threadStore.settleKey(job.threadKey, repo.slug, pr.number, id);
              },
              retryAt: () => new Date(now().getTime() + retryAfterMs),
              now,
              beforeStart: requestReserve(config, forges, log).beforeJob,
              log,
            }),
            drainRequested: () => stops > 0,
            ...(siteSettingsChanged === undefined ? {} : { siteSettingsChanged }),
            onJobEnd: jobCounters.onJobEnd,
            takeExpiredWaits: async () =>
              (await takeExpired()) + (await announceUnstarted(workerId)),
            presence: {
              announce: async () => {
                await presence.announce(self);
                if (compared) return;
                compared = true;
                await compareSharedSettings({ presence, log }, settings, self);
              },
              leave: () => presence.leave(self),
            },
            onJobError: (...failure) => {
              failed += 1;
              return lostNotices.onJobError(...failure);
            },
          },
          {
            workerId,
            mode: options.mode,
            ...(window === undefined ? {} : { claimUntil: window.claimUntil }),
            capabilities: options.capabilities,
            retryPolicy: toRetryPolicy(config),
            caps: toWorkerCaps(config),
            staleSeconds: Math.ceil(parseDuration(config.jobs.lease) / 1000),
            heartbeatMs: parseDuration(config.jobs.heartbeat),
            ...(options.shutdownGraceMs === undefined
              ? {}
              : { shutdownGraceMs: options.shutdownGraceMs }),
          },
        );
        stopWorker = (how) => {
          worker.stop(how);
        };
        // A request that came while the worker was starting.
        if (stops > 0) pass();
        const endDueWork = workerDueWork({
          ...{ config, clock, log, db, forges, mode: options.mode },
          ...{ capabilities: options.capabilities, host: runtime.hostname },
          settingsFile: settingsFileOf(runtime, options.configOrigin),
          ...(window === undefined ? {} : { endsAt: window.endsAt }),
        });
        const summary = await worker.done.finally(() => endDueWork(stops > 0));
        return { ...summary, failed };
      } finally {
        removeStop?.();
        // No renewal may land after the release: stop the timer, then wait out one in flight.
        released = true;
        heldUnder = null;
        renewal?.cancel();
        await renewing;
        for (const key of identities.leaseKeys()) {
          await ownership.release(key, instanceId).catch(() => false);
        }
        await leases.release();
        await reporting.close();
        await db.close().catch(() => undefined);
      }
    },
  };
}
