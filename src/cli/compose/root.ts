import path from "node:path";

import { PgAuditStore, PgCommandSpendStore } from "../../authz/pgStores.js";
import { routeRepo } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { Db, Queryable, SqlParam } from "../../core/db.js";
import { schemaStatus } from "../../core/migrate.js";
import type { SchemaStatus } from "../../core/migrate.js";
import { createHandlerRegistry } from "../../core/handlers.js";
import { JOB_FAILED_NOTICE } from "../../core/jobEndings.js";
import { createLogger } from "../../core/log.js";
import { holdOwnership } from "../../core/ownership.js";
import { createRepoOwnershipStore } from "../../core/ownershipPg.js";
import { PgJobStore } from "../../core/queue.js";
import type { OnExhausted } from "../../core/storeTypes.js";
import type { HandlerRegistry, JobNeed, Logger, WorkerMode } from "../../core/types.js";
import { makeWorkerId, startWorker } from "../../core/worker.js";
import type { WorkerSummary } from "../../core/worker.js";
import type { ForgeRegistry } from "../../forge/types.js";
import { METRIC_CATALOGUE, REJECTED_METRIC } from "../../observability/catalogue.js";
import { noopExporter } from "../../observability/noop.js";
import { MetricRegistry } from "../../observability/registry.js";
import type { MetricsExporter } from "../../observability/types.js";
import type { HandlerDeps } from "../../pipeline/handlers/deps.js";
import { registerHandlers } from "../../pipeline/handlers/registry.js";
import { parseDuration } from "../../util/duration.js";
import { checkRootIsolation } from "../../workspace/preflight.js";
import type { RootProbe, RunnerEnforcement } from "../../workspace/preflight.js";
import {
  EphemeralCommandConsentStore,
  EphemeralEffectLedger,
  EphemeralHoldStore,
  EphemeralLimitGrantStore,
  EphemeralOptInStore,
  EphemeralThreadStore,
  EphemeralWaitStore,
} from "../ephemeral/stores.js";
import { composeForges } from "./forges.js";
import { composeHandlerDeps, leaseKeyOf } from "./handlerDeps.js";
import type { HandlerStores } from "./handlerDeps.js";
import { toRetryPolicy } from "./host.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";
import { composeSecrets } from "./secrets.js";

/** Environment variable holding the Postgres connection string. Its value is a credential and is never printed. */
export const ENV_DATABASE_URL = "HAIL_DATABASE_URL";

/** How one worker process is asked to run. */
export interface ComposeWorkerOptions {
  readonly mode: WorkerMode;
  /** What this host offers; a worker claims only kinds whose needs it covers. Empty: short jobs only. */
  readonly capabilities: ReadonlySet<JobNeed>;
  /**
   * Keep thread, wait, effect, hold, opt-in, limit-grant and command-consent
   * state in this process's memory. A developer aid: refused unless every
   * served repository is in shadow mode, and announced through `warn`.
   */
  readonly ephemeralState: boolean;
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
  run(): Promise<WorkerSummary>;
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

/** The repositories this instance serves (listed, routed here, not off), by slug. */
export function servedRepos(config: HailConfig): string[] {
  return Object.keys(config.repos).filter((slug) => routeRepo(config, slug) !== "drop");
}

const ENFORCEMENT_ORDER: readonly RunnerEnforcement[] = ["prompt-only", "tool-policy", "sandboxed"];

/**
 * The weakest enforcement a role that writes a workspace (`fix`, `resolve`)
 * accepts in any served repository. A role that states none accepts anything,
 * which is the weakest answer. Null when no served repository has such a role.
 */
export function weakestWriteEnforcement(config: HailConfig): RunnerEnforcement | null {
  let weakest: RunnerEnforcement | null = null;
  for (const slug of servedRepos(config)) {
    const roles = config.repos[slug]?.roles;
    for (const role of [roles?.fix, roles?.resolve]) {
      if (role === undefined) continue;
      const level = role.min_enforcement ?? "prompt-only";
      if (
        weakest === null ||
        ENFORCEMENT_ORDER.indexOf(level) < ENFORCEMENT_ORDER.indexOf(weakest)
      ) {
        weakest = level;
      }
    }
  }
  return weakest;
}

/**
 * The start-up check behind "agents cannot write the host root".
 *
 * Invariant: a worker that can run workspace jobs does not start while a
 * served repository has a role that writes a workspace and the check found a
 * problem, unless the operator set `workspace.accept_detection_only`. A
 * worker without the `workspace` capability never hands out a workspace, so
 * the check does not apply to it.
 *
 * @throws {ComposeError} naming the problem codes and the settings involved.
 */
export async function assertRootIsolation(
  config: HailConfig,
  options: Pick<ComposeWorkerOptions, "capabilities" | "warn" | "rootProbe">,
): Promise<void> {
  if (!options.capabilities.has("workspace")) return;
  const enforcement = weakestWriteEnforcement(config);
  if (enforcement === null) return;
  const { root, host_root: hostRoot, accept_detection_only: accepted } = config.workspace;
  const codes: string[] =
    hostRoot === undefined || root === undefined
      ? ["roots-not-configured"]
      : (
          await checkRootIsolation(
            {
              workRoot: path.resolve(root),
              hostRoot: path.resolve(hostRoot),
              runnerEnforcement: enforcement,
              agentIdentity: { kind: "same-user" },
            },
            options.rootProbe,
          )
        ).map((problem) => problem.code);
  if (codes.length === 0) return;
  if (accepted && !codes.includes("roots-overlap") && !codes.includes("roots-not-configured")) {
    options.warn(
      `WARNING: agents are not kept out of the host root (${codes.join(", ")}); ` +
        "workspace.accept_detection_only is set, so a change there is detected, not prevented.\n",
    );
    return;
  }
  throw new ComposeError(
    `workspace isolation check failed (${codes.join(", ")}): roles that write a workspace are ` +
      "refused. Set workspace.root and workspace.host_root to separate directories that agents " +
      "cannot write, require `sandboxed` runners for the fix and resolve roles, run this worker " +
      "without the workspace capability, or accept detection only with workspace.accept_detection_only",
  );
}

function ephemeralStores(
  jobs: PgJobStore,
  now: () => Date,
): Omit<HandlerStores, "jobs" | "audit" | "commandSpend"> {
  return {
    threads: new EphemeralThreadStore(now),
    effects: new EphemeralEffectLedger(now),
    waits: new EphemeralWaitStore((job) => jobs.enqueue(job), now),
    holds: new EphemeralHoldStore(now),
    optIns: new EphemeralOptInStore(),
    limitGrants: new EphemeralLimitGrantStore(),
    commandConsent: new EphemeralCommandConsentStore(),
  };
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

/**
 * Refuses to go on unless the database's schema is exactly the one this
 * build ships: every migration applied, none unknown, none edited.
 *
 * Invariant: a process that reads and writes job and lease rows never runs
 * against a schema it was not written for, and never migrates by itself. On
 * any other answer, including a failure to ask, the pool is closed and the
 * process does not start. The message names files and the command to run.
 */
export async function assertSchemaCurrent(
  db: Db,
  runtime: Pick<HostRuntime, "readMigrations">,
): Promise<void> {
  let status: SchemaStatus;
  try {
    status = await schemaStatus(db, await runtime.readMigrations());
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
  if (status.state === "current") return;
  await db.close().catch(() => undefined);
  const detail =
    status.state === "behind"
      ? `${String(status.pending.length)} migration(s) are not applied; run \`hail migrate\` first`
      : status.state === "ahead"
        ? `the database has migrations this build does not know (${status.unknown.join(", ")}); it was migrated by a newer build, so run that build (\`hail migrate\` of this build refuses too)`
        : `applied migrations differ from the shipped files (${status.changed.join(", ")}); restore them, then run \`hail migrate\``;
  throw new ComposeError(`the database schema is not current: ${detail}`);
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
  if (!options.ephemeralState) {
    throw new ComposeError(
      "this build has no Postgres store for thread, wait, effect, hold, opt-in, limit-grant " +
        "and command-consent state yet, so a worker cannot keep its state durably. For a " +
        "shadow-mode trial only, pass --ephemeral-state",
    );
  }
  const live = served.filter((slug) => routeRepo(config, slug) === "live");
  if (live.length > 0) {
    throw new ComposeError(
      `--ephemeral-state is refused while a served repository is live (${String(live.length)} ` +
        "found): state kept in memory is lost at exit and a live effect would be repeated. " +
        "Set mode: shadow on every served repository",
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
  options.warn(
    "WARNING: --ephemeral-state: thread, wait, effect, hold, opt-in, limit-grant and " +
      "command-consent state is kept in THIS PROCESS'S MEMORY and is lost when it exits. " +
      "Shadow mode only. Never use this for real work.\n",
  );
  log.event("worker.ephemeral-state", { repos: served.length });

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
      ...ephemeralStores(jobs, now),
    },
    ownership,
    instanceId,
    clock,
    log,
    metrics: {
      inc: (name, labels, value) => {
        metrics.inc(name, labels, value);
      },
    },
  });
  const registry = registerHandlers(deps, {}, flushingRegistry(flush));

  const ttlMs = parseDuration(config.routing.lease_ttl);
  const leaseKeys = served.map((slug) => {
    const forgeId = config.repos[slug]?.forge ?? config.default_forge;
    return leaseKeyOf(forges, { forgeId, slug });
  });
  const hold = (): Promise<unknown> =>
    holdOwnership(ownership, leaseKeys, { instanceId, ttlMs }, log).catch(() => undefined);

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
      try {
        await hold();
        // Renewal is a convenience, not a guard: every job and every write reads the lease again.
        const renew = (): void => {
          renewal = clock.setTimer(
            () => {
              void hold().then(renew);
            },
            Math.max(1000, Math.floor(ttlMs / 3)),
          );
        };
        renew();
        const worker = await startWorker(
          { store: jobs, registry, clock, log },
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
        return await worker.done;
      } finally {
        removeStop?.();
        renewal?.cancel();
        for (const key of leaseKeys) {
          await ownership.release(key, instanceId).catch(() => false);
        }
        await flush();
        await db.close().catch(() => undefined);
      }
    },
  };
}
