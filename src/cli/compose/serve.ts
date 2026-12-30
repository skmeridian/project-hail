import type { HailConfig } from "../../config/types.js";
import { readSiteTree } from "../../core/siteTree.js";
import { SITE_SETTINGS_LOOK_MS } from "../../core/workerLoop.js";
import type { FollowedSite } from "./siteConfig.js";
import type { Clock } from "../../core/types.js";
import { siteWatch } from "./siteWatch.js";
import type { Db, Queryable } from "../../core/db.js";
import { isRepoIdKnown } from "../../core/repoNames.js";
import { createGitHubWebhookSource } from "../../forge/github/index.js";
import type { WebhookSource } from "../../forge/types.js";
import { createWebhookHandler } from "../../webhook/handler.js";
import { createHealthMonitor } from "../../webhook/health.js";
import { createWebhookServer } from "../../webhook/server.js";
import type { ListenOptions } from "../../webhook/server.js";
import type { WebhookDeps } from "../../webhook/types.js";
import { composeLogging, requireServed } from "./base.js";
import { followConfig } from "./configNow.js";
import type { ConfigSource } from "./configNow.js";
import type { ConfigNow } from "./configNow.js";
import { forgesInUse, listedRepo } from "./forges.js";
import { composeMetrics } from "./metrics.js";
import type { ProcessMetrics } from "./metrics.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";
import { ingestQueueOf, processedEventsOn } from "./scheduled.js";
import { readSetting } from "./secrets.js";
import type { ComposedSecrets } from "./secrets.js";

/** The largest delivery that is read. The events Hail subscribes to are far smaller. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_CONNECTIONS = 128;
/** How long requests in flight may take to finish after a stop request. */
const DRAIN_MS = 10_000;
const PROBE = { intervalMs: 10_000, timeoutMs: 5_000 };

/**
 * The webhook source of every forge that a served repository lives on and
 * that has webhooks enabled.
 *
 * Invariants:
 * - Only the webhook secrets are read. No credential for a code host is
 *   needed or touched, so the process that faces the network holds none.
 * - A forge without a readable secret is an error, never a source that lets
 *   everything through.
 *
 * @throws {ComposeError} naming the setting.
 */
export async function composeWebhookSources(
  config: HailConfig,
  secrets: Pick<ComposedSecrets, "read">,
): Promise<ReadonlyMap<string, WebhookSource>> {
  const sources = new Map<string, WebhookSource>();
  for (const forgeId of forgesInUse(config)) {
    const forge = config.forges[forgeId];
    if (forge?.webhook.enabled !== true) continue;
    if (forge.kind !== "github") {
      throw new ComposeError(
        `forges.${forgeId}: kind ${forge.kind} is not wired into the command line yet; only github is`,
      );
    }
    const at = `forges.${forgeId}.webhook`;
    const { secret, previous_secret: previous } = forge.webhook;
    if (secret === undefined) throw new ComposeError(`${at}.secret is required`);
    const accepted = [await readSetting(secrets, `${at}.secret`, secret)];
    if (previous !== undefined) {
      accepted.push(await readSetting(secrets, `${at}.previous_secret`, previous));
    }
    sources.set(
      forgeId,
      createGitHubWebhookSource({
        forgeId,
        defaultForgeId: config.default_forge,
        secrets: accepted,
        selfLogins: forge.bot_login === undefined ? [] : [forge.bot_login],
        selfAccountIds: [forge.bot_id],
      }),
    );
  }
  if (sources.size === 0) {
    throw new ComposeError(
      "no served repository is on a forge with webhooks enabled (forges.*.webhook.enabled)",
    );
  }
  return sources;
}

/**
 * Which repositories events are taken in for: those of the configuration,
 * and one whose id has a thread already. That one was renamed, and the worker
 * decides about its events.
 *
 * A repository that is not listed is looked up in the file as it is now,
 * because the code host does not send a delivery again that was answered with
 * success. When the file cannot be used, this throws and the delivery is
 * refused: "not known" is not "not configured".
 */
export function servesRepo(current: ConfigNow, db: Queryable): WebhookDeps["serves"] {
  return async (repo) => {
    if (listedRepo(current.known(), repo) !== undefined) return true;
    const config = await current.reread();
    if (listedRepo(config, repo) !== undefined) return true;
    if (repo.id === undefined) return false;
    return isRepoIdKnown(db, repo.forgeId === config.default_forge ? "" : repo.forgeId, repo.id);
  };
}

/** Ends when other settings count now. Never, where the file allows no changes. */
async function otherSettings(
  changed: (() => Promise<boolean>) | undefined,
  clock: Pick<Clock, "sleep">,
  signal: AbortSignal,
): Promise<void> {
  if (changed === undefined) return new Promise(() => undefined);
  while (!signal.aborted && !(await changed())) {
    await clock.sleep(SITE_SETTINGS_LOOK_MS, signal).catch(() => undefined);
  }
}

/** Listens until a stop request or other settings, then lets the requests in flight finish. */
async function serveUntilStopped(
  {
    sources,
    db,
    log,
    current,
    reporting,
    settingsChanged,
  }: Pick<ReturnType<typeof composeLogging>, "log"> & {
    readonly sources: ReadonlyMap<string, WebhookSource>;
    readonly db: Db;
    readonly current: ConfigNow;
    readonly reporting: ProcessMetrics;
    readonly settingsChanged: (() => Promise<boolean>) | undefined;
  },
  { clock, onStop }: Pick<HostRuntime, "clock" | "onStop">,
  listen: ListenOptions,
): Promise<void> {
  const server = createWebhookServer({
    ...{ clock, log, maxBodyBytes: MAX_BODY_BYTES, maxConnections: MAX_CONNECTIONS },
    handle: createWebhookHandler({
      ...{ clock, log, maxBodyBytes: MAX_BODY_BYTES },
      sourceFor: (forgeId) => sources.get(forgeId),
      serves: servesRepo(current, db),
      store: ingestQueueOf(current.known(), db),
      processedEvents: processedEventsOn(db),
      onDelivery: (forge, result) => {
        reporting.metrics.inc("hail_webhook_deliveries_total", { forge, result });
      },
    }),
    health: createHealthMonitor({
      ...{ ...PROBE, clock, log },
      probe: async () => {
        await db.query("SELECT 1");
      },
    }),
  });
  const ended = new AbortController();
  let removeStop = (): void => undefined;
  const stopped = new Promise<void>((resolve) => {
    removeStop = onStop(resolve);
  });
  try {
    await server.listen(listen).catch((error: unknown) => {
      const code = error instanceof Error && "code" in error ? String(error.code) : "unknown";
      throw new ComposeError(`cannot listen on the address given by --host and --port (${code})`);
    });
    // After the webhook port is taken, so a wrong metrics port can never cost a delivery.
    reporting.start(db);
    await Promise.race([stopped, otherSettings(settingsChanged, clock, ended.signal)]);
    ended.abort();
    await server.close(DRAIN_MS);
  } finally {
    removeStop();
    await reporting.close();
  }
}

/**
 * `hail serve`: receives webhooks, checks their signature over the raw
 * bytes and queues jobs, until it is asked to stop.
 *
 * Invariant: it holds the webhook secrets and the database and nothing
 * else: no credential for a code host, no agent, no ownership lease and no
 * file. Any number of copies may run at once. Metrics have a listener of
 * their own and are never offered on the port that takes webhooks.
 *
 * @throws {ComposeError} when it cannot start; the message names settings, never a value.
 */
export async function runServe(
  config: HailConfig,
  runtime: HostRuntime,
  options: ListenOptions & {
    readonly schema?: string;
    /** Where the configuration came from, to notice when it changes. */
    readonly follow: Pick<ConfigSource, "origin" | "parse">;
    readonly metricsPort?: number;
    /** What people changed on the website, to end when that changes. Omitted: nobody looks. */
    readonly site?: FollowedSite;
  },
): Promise<void> {
  requireServed(config);
  const logging = composeLogging(config, runtime, options);
  const { log, secrets } = logging;
  const sources = await composeWebhookSources(config, secrets);
  const { files, clock } = runtime;
  const current = followConfig(config, { ...options.follow, files, clock }, log);
  const reporting = composeMetrics({
    ...{ config, log, secrets, command: "serve", staysUp: true },
    ...{ fetch: runtime.fetch, clock: runtime.clock },
    ...(options.metricsPort === undefined ? {} : { port: options.metricsPort }),
    configNow: () => current.known(),
  });
  const db = await logging.openDb();
  try {
    const { site } = options;
    const settingsChanged =
      site === undefined
        ? undefined
        : siteWatch({ site, read: () => readSiteTree(db), clock, log });
    const deps = { sources, db, log, current, reporting, settingsChanged };
    await serveUntilStopped(deps, runtime, options);
  } finally {
    await db.close().catch(() => undefined);
  }
}
