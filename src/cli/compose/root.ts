import { PgAuditStore, PgCommandSpendStore } from "../../authz/pgStores.js";
import { routeRepo } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { Db, Queryable, SqlParam } from "../../core/db.js";
import { PgEffectLedger } from "../../core/effects.js";
import { PgHoldStore } from "../../core/holds.js";
import { PgThreadStore } from "../../core/threads.js";
import { PgWaitStore } from "../../core/waits.js";
import { createHandlerRegistry } from "../../core/handlers.js";
import { defaultFailureNotice, JOB_FAILED_NOTICE } from "../../core/jobEndings.js";
import { createLogger } from "../../core/log.js";
import { holdOwnership } from "../../core/ownership.js";
import { createRepoOwnershipStore } from "../../core/ownershipPg.js";
import { PgJobStore } from "../../core/queue.js";
import { PgRetryBudgetStore } from "../../core/retryBudgetStore.js";
import { PgRuntimeConfigStore } from "../../core/runtimeConfig.js";
import type { OnExhausted } from "../../core/storeTypes.js";
import type { HandlerRegistry, JobNeed, Logger, WorkerMode } from "../../core/types.js";
import { makeWorkerId, startWorker } from "../../core/worker.js";
import type { WorkerSummary } from "../../core/worker.js";
import type { ForgeRegistry } from "../../forge/types.js";
import { METRIC_CATALOGUE, REJECTED_METRIC } from "../../observability/catalogue.js";
import { noopExporter } from "../../observability/noop.js";
import { MetricRegistry } from "../../observability/registry.js";
import type { MetricsExporter } from "../../observability/types.js";
import type { RootProbe } from "../../workspace/preflight.js";
import type { HandlerDeps } from "../../pipeline/handlers/deps.js";
import { registerHandlers } from "../../pipeline/handlers/registry.js";
import { parseDuration } from "../../util/duration.js";
import { composeForges } from "./forges.js";
import { composeHandlerDeps, ownershipOf } from "./handlerDeps.js";
import type { HandlerStores } from "./handlerDeps.js";
import { toRetryPolicy } from "./host.js";
import { ownedOrNotNow } from "./ownedJobs.js";
import { interimGovernor } from "./interimGovernor.js";
import { repoIdentities } from "./repoIdentity.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";
import { composeSecrets } from "./secrets.js";
import { assertRootIsolation, assertSchemaCurrent, servedRepos } from "./startChecks.js";
import { unavailableAgentStep } from "./unavailableAgentStep.js";
import { unavailableStores } from "./unavailableStores.js";

/** Environment variable holding the Postgres connection string. Its value is a credential and is never printed. */
export const ENV_DATABASE_URL = "HAIL_DATABASE_URL";

/** How one worker process is asked to run. */
export interface ComposeWorkerOptions {
  readonly mode: WorkerMode;
  /** What this host offers; a worker claims only kinds whose needs it covers. Empty: short jobs only. */
  readonly capabilities: ReadonlySet<JobNeed>;
  /**
   * Replaces state stores. For tests only: the opt-in, limit-grant and
   * command-consent stores have no Postgres implementation yet, and a test
   * that needs them working passes in-memory ones. The command line never
   * sets this.
   */
  readonly stores?: Partial<Pick<HandlerStores, "optIns" | "limitGrants" | "commandConsent">>;
  /** Replaces the loop governor. Default: `interimGovernor`, the configured round limit over the thread store. */
  readonly loopGovernor?: HandlerDeps["loopGovernor"];
  /** Postgres schema. Omitted: the role's default. */
  readonly schema?: string;
  /** Receives the loud, human-readable warnings (standard error). */
  readonly warn: (text: string) => void;
  /** After a stop request, in-flight jobs get this long before their signal is aborted. */
  readonly shutdownGraceMs?: number;
  /** Replaces the file-system probe of the root isolation check. Tests only need this seam; the default is the real one. */
  readonly rootProbe?: RootProbe;
  /** Replaces the metrics exporter. Default: none (metrics are recorded in memory and not sent). */
  readonly exporter?: MetricsExporter;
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
   * it ends or a stop is requested, then releases the leases, flushes the
   * sinks and closes the database. Never leaves a timer or a connection open.
   */
  run(): Promise<WorkerSummary & { readonly failed: number }>;
  /** Closes the database without running. For a caller that composed and then decided not to run. */
  close(): Promise<void>;
}

/** The notice job stored when a claim stops a job for good. A notice job itself gets none, so notices cannot loop. */
export const exhaustedNotice: OnExhausted = (job, reason) =>
  job.kind === "run.notice"
    ? []
    : [
        {
          kind: "run.notice",
          threadKey: job.threadKey,
          dedupeKey: `${job.threadKey}:run.notice:${JOB_FAILED_NOTICE}:${job.kind}:${reason}`,
          payload: {
            notice: JOB_FAILED_NOTICE,
            failedJobId: job.id,
            failedKind: job.kind,
            reason,
          },
        },
      ];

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

/** Wraps a registry so that `after` runs when any handler ends, however it ends. */
function flushingRegistry(after: () => Promise<void>): HandlerRegistry {
  const inner = createHandlerRegistry();
  return {
    register: (kind, handler) => {
      inner.register(kind, async (ctx) => {
        try {
          return await handler(ctx);
        } finally {
          await after();
        }
      });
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
 *   repository, a failed isolation check and an uncomposed forge kind are
 *   all {@link ComposeError}s, raised before anything is claimed.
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
  if (instanceId === undefined) {
    throw new ComposeError(
      "routing.instance_id is required to run a worker: a name that stays the same across " +
        "restarts and differs from every other instance sharing the database",
    );
  }
  const served = servedRepos(config);
  if (served.length === 0) {
    throw new ComposeError(
      "this instance serves no repository (see routing.owned_repos and repos.*.mode)",
    );
  }
  const live = served.filter((slug) => routeRepo(config, slug) === "live");
  if (live.length > 0) {
    throw new ComposeError(
      `this build runs shadow mode only, and ${String(live.length)} served repositories are ` +
        "live: the worker does not yet compose everything a live run needs (see " +
        "docs/deployment.md). Set mode: shadow on every served repository",
    );
  }
  await assertRootIsolation(config, options);

  const url = runtime.env[ENV_DATABASE_URL];
  if (url === undefined || url.trim() === "") {
    throw new ComposeError(`${ENV_DATABASE_URL} is not set`);
  }
  const secrets = composeSecrets(config, { env: runtime.env, files: runtime.files, now });
  secrets.protect(url);
  const log = createLogger({
    clock,
    sinks: [{ write: (line) => runtime.logLine(secrets.registry.scrub(line)) }],
    base: { instance_id: instanceId },
  });
  if (options.stores === undefined) {
    // Said once, at start: these features answer "no" until their stores exist.
    options.warn(
      "hail: opt-in, limit-grant and command-consent state has no durable store in this " +
        "build. Consent by command (consent.mode: command), opt-in times and limit grants " +
        "are treated as absent.\n",
    );
    log.event("worker.stores-unavailable", {
      stores: ["opt_in", "limit_grant", "command_consent"],
    });
  }

  const metrics = new MetricRegistry({
    definitions: METRIC_CATALOGUE,
    now,
    rejectedMetric: REJECTED_METRIC,
  });
  const exporter = options.exporter ?? noopExporter;
  if (options.exporter === undefined && config.observability.metrics.exporter !== "none") {
    log.event("observability.exporter-not-composed", {
      exporter: config.observability.metrics.exporter,
    });
  }
  const flush = async (): Promise<void> => {
    await exporter.flush().catch(() => undefined);
  };

  const forges = await composeForges(config, { secrets, fetch: runtime.fetch, clock, log });
  const db = runtime.connectDb({
    connectionString: url,
    ...(options.schema === undefined ? {} : { schema: options.schema }),
    onIdleError: (err) => {
      log.event("db.idle-error", { error: err.name });
    },
  });
  await assertSchemaCurrent(db, runtime);
  const jobs = new PgJobStore(db, {
    onExhausted: exhaustedNotice,
    maxAttempts: config.jobs.max_attempts,
  });
  const ownership = createRepoOwnershipStore(db);
  const identities = repoIdentities(
    forges,
    served.map((slug) => ({ forgeId: config.repos[slug]?.forge ?? config.default_forge, slug })),
    log,
  );
  const threadStore = new PgThreadStore(db);
  const deps = composeHandlerDeps({
    config,
    forges,
    stores: {
      jobs,
      audit: new PgAuditStore(loose(db)),
      commandSpend: new PgCommandSpendStore({
        ...loose(db),
        transaction: (fn) => db.transaction((tx) => fn(loose(tx))),
      }),
      threads: threadStore,
      effects: new PgEffectLedger(db),
      waits: new PgWaitStore(db),
      holds: new PgHoldStore(db),
      ...unavailableStores(),
      ...options.stores,
    },
    ownership,
    identities,
    instanceId,
    clock,
    log,
    loopGovernor:
      options.loopGovernor ??
      interimGovernor({ config, threads: threadStore, defaultForgeId: forges.defaultForgeId }),
    agentStep: unavailableAgentStep(runtime.hostname),
    metrics: {
      inc: (name, labels, value) => {
        metrics.inc(name, labels, value);
      },
    },
  });
  const registry = registerHandlers(deps, {}, flushingRegistry(flush));

  const ttlMs = parseDuration(config.routing.lease_ttl);
  const lease = { instanceId, ttlMs };
  const retryAfterMs = Math.max(1000, Math.floor(ttlMs / 3));
  const threads = deps.threads;
  let failed = 0;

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
        // An unreadable lease is not "nothing to do": the worker does not start, and says why.
        await identities.start();
        const first = await holdOwnership(ownership, identities.leaseKeys(), lease, log);
        if ([...first.values()].includes("unreadable")) {
          throw new ComposeError("the repository ownership lease could not be read or taken");
        }
        // Renewal is a convenience, not a guard: every job and every write reads the lease again.
        const renew = (): void => {
          if (released) return;
          renewal = clock.setTimer(() => {
            if (released) return;
            renewing = identities
              .resolve()
              .then(() => holdOwnership(ownership, identities.leaseKeys(), lease, log))
              .catch((error: unknown) => {
                log.event("ownership.renew-failed", {
                  error: error instanceof Error ? error.name : "unknown",
                });
              })
              .then(renew);
          }, retryAfterMs);
        };
        renew();
        const worker = await startWorker(
          {
            store: jobs,
            registry,
            clock,
            log,
            failureNotice: defaultFailureNotice,
            retryBudget: new PgRetryBudgetStore(db),
            headReader: { headOf: async (key) => (await threads.get(key))?.headSha ?? null },
            runtimeConfig: new PgRuntimeConfigStore(db),
            preflight: ownedOrNotNow({
              defaultForgeId: forges.defaultForgeId,
              decide: (repo) =>
                ownershipOf({ config, forges, ownership, identities, instanceId }, repo),
              retryAt: () => new Date(now().getTime() + retryAfterMs),
              log,
            }),
            onJobError: () => {
              failed += 1;
              return Promise.resolve();
            },
          },
          {
            workerId: makeWorkerId(runtime.hostname, runtime.pid, now().getTime().toString(36)),
            mode: options.mode,
            capabilities: options.capabilities,
            retryPolicy: toRetryPolicy(config),
            caps: { total: config.jobs.short_concurrency, long: config.jobs.concurrency },
            staleSeconds: Math.ceil(parseDuration(config.jobs.lease) / 1000),
            heartbeatMs: parseDuration(config.jobs.heartbeat),
            ...(options.shutdownGraceMs === undefined
              ? {}
              : { shutdownGraceMs: options.shutdownGraceMs }),
          },
        );
        let stops = 0;
        removeStop = runtime.onStop(() => {
          stops += 1;
          log.event("worker.stop-requested", { count: stops });
          // The first request lets in-flight jobs finish; a second one interrupts them.
          worker.stop(stops > 1 ? { abortInFlight: true } : {});
        });
        return { ...(await worker.done), failed };
      } finally {
        removeStop?.();
        // No renewal may land after the release: stop the timer, then wait out one in flight.
        released = true;
        renewal?.cancel();
        await renewing;
        for (const key of identities.leaseKeys()) {
          await ownership.release(key, instanceId).catch(() => false);
        }
        await flush();
        await db.close().catch(() => undefined);
      }
    },
  };
}
