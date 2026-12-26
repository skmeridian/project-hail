import { randomUUID } from "node:crypto";

import { routeRepo } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import type { Db, SqlParam } from "../../core/db.js";
import { countLongOff } from "../../core/statusRead.js";
import type { Clock, Logger } from "../../core/types.js";
import type { FetchFn } from "../../forge/transport.js";
import { METRIC_CATALOGUE, REJECTED_METRIC } from "../../observability/catalogue.js";
import { createMetricsHandler } from "../../observability/metricsHandler.js";
import { listenMetrics } from "../../observability/metricsServer.js";
import type { ListenMetrics, MetricsServer } from "../../observability/metricsServer.js";
import { udpSender } from "../../observability/node.js";
import { otlpUrl } from "../../observability/otlp.js";
import type { HttpPost } from "../../observability/otlp.js";
import { createOtlpMetricsExporter } from "../../observability/otlpMetrics.js";
import { outageLog } from "../../observability/outage.js";
import { MetricRegistry } from "../../observability/registry.js";
import { applySnapshot, readSnapshot } from "../../observability/snapshot.js";
import { createStatsdExporter } from "../../observability/statsd.js";
import type { Metrics, MetricsExporter, MetricsReader } from "../../observability/types.js";
import { parseDuration } from "../../util/duration.js";
import type { ComposedSecrets } from "./secrets.js";
import { stopReminderMs } from "./stopReminder.js";

/** The longest the end of a process waits for its metrics to leave. */
export const FINAL_FLUSH_MS = 5_000;
/** The longest a scrape or a push waits for the numbers that come from the database. */
const REFRESH_LIMIT_MS = 3_000;
/** The database is read for a scrape at most this often, however often somebody asks. */
const REFRESH_EVERY_MS = 5_000;
/** How long after a failed attempt the endpoint tries to listen again. */
const LISTEN_RETRY_MS = 30_000;
/** StatsD has no interval of its own in the configuration. */
const STATSD_EVERY_MS = 15_000;

/** What a process needs to report its metrics. */
export interface MetricsInput {
  readonly config: HailConfig;
  /** The configuration as the process knows it now, where it reads the file again. Default: `config`. */
  readonly configNow?: () => HailConfig;
  /** The command, such as `worker`: tells the processes of one installation apart. */
  readonly command: string;
  /** False for a process that ends by itself within a run: it opens no endpoint, because no scrape would find it. */
  readonly staysUp: boolean;
  /** Replaces `observability.metrics.port`, for a second process on the same host. */
  readonly port?: number;
  readonly secrets: Pick<ComposedSecrets, "read">;
  readonly fetch: FetchFn;
  readonly clock: Clock;
  readonly log: Logger;
  /** Opens the scrape endpoint. Default: a real listener. */
  readonly listen?: ListenMetrics;
}

/** The metrics of one process, and their way out of it. */
export interface ProcessMetrics {
  readonly metrics: Metrics;
  /** Opens the endpoint or starts the interval. Returns at once and never throws. */
  start(db: Pick<Db, "query">): void;
  /** Sends what is left, within {@link FINAL_FLUSH_MS}, and stops. Call it before the database is closed. Never rejects. */
  close(): Promise<void>;
}

/** How many served repositories are live and how many in shadow mode. Both are always present, so zero is a statement. */
export function repositoriesByMode(
  config: HailConfig,
): Readonly<Record<"live" | "shadow", number>> {
  const count = { live: 0, shadow: 0 };
  for (const { slug } of Object.values(config.repos)) {
    const mode = routeRepo(config, slug);
    if (mode !== "drop") count[mode] += 1;
  }
  return count;
}

/** One word for the whole process, sent with every OTLP request. */
function writeModeOfProcess({ live, shadow }: ReturnType<typeof repositoriesByMode>): string {
  if (live > 0 && shadow > 0) return "mixed";
  return live > 0 ? "live" : "shadow";
}

/** The exporters' HTTP boundary over the host's `fetch`. `stop` ends a request the process no longer waits for. */
function httpPost(fetch: FetchFn, stop: AbortSignal): HttpPost {
  return async (url, init) => {
    const response = await fetch(url, {
      ...{ method: init.method, headers: init.headers, body: init.body },
      signal: init.signal === undefined ? stop : AbortSignal.any([init.signal, stop]),
      // A redirect would carry the configured headers to a host nobody configured.
      redirect: "manual",
    });
    const headers = new Map<string, string>();
    response.headers.forEach((value, name) => headers.set(name.toLowerCase(), value));
    return {
      status: response.status,
      headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
      text: () => response.text(),
    };
  };
}

/** What sends, and how often while the process runs. Null: nothing is pushed. */
interface Push {
  readonly exporter: MetricsExporter;
  readonly everyMs: number;
}

type OtlpSettings = Extract<HailConfig["observability"]["metrics"], { readonly exporter: "otlp" }>;

/**
 * The OTLP exporter. The headers are resolved at the first push that can read
 * them, so a credential that cannot be read costs the metrics and nothing else.
 */
function otlpExporter(
  { config, command, secrets, fetch, clock, log }: MetricsInput,
  { endpoint, headers: configured }: OtlpSettings,
  reader: MetricsReader,
  modes: ReturnType<typeof repositoriesByMode>,
  stop: AbortSignal,
): MetricsExporter {
  const instance = config.routing.instance_id;
  const resource = {
    "service.name": "hail",
    // Counters are cumulative per process, so every process is its own instance.
    "service.instance.id": randomUUID(),
    "hail.command": command,
    "hail.write_mode": writeModeOfProcess(modes),
    ...(instance === undefined ? {} : { "hail.instance_id": instance }),
  };
  const outage = outageLog(log, {
    failed: "metrics.credential.failed",
    recovered: "metrics.credential.recovered",
  });
  let exporter: MetricsExporter | undefined;
  const build = async (): Promise<MetricsExporter | undefined> => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(configured)) {
      try {
        headers[name] = await secrets.read(value);
      } catch {
        outage.failed({ setting: `observability.metrics.headers.${name}` });
        return undefined;
      }
    }
    outage.succeeded();
    return createOtlpMetricsExporter(
      {
        post: httpPost(fetch, stop),
        sleep: (ms) => clock.sleep(ms, stop),
        ...{ now: () => clock.now(), log },
      },
      { reader, target: { url: otlpUrl(endpoint, "metrics"), headers }, resource },
    );
  };
  return {
    flush: async () => {
      exporter ??= await build();
      await exporter?.flush();
    },
  };
}

/**
 * Builds the metrics registry of a process and the exporter that
 * `observability.metrics` selects: none, a scrape endpoint, OTLP or StatsD.
 *
 * Invariants:
 * - Nothing a job does waits for a metric to leave. Recording is in memory;
 *   sending happens beside the work, one push at a time, and at the end of the
 *   process for at most {@link FINAL_FLUSH_MS}.
 * - An exporter that is slow, down or refuses, and a port that is taken,
 *   never fail the process. Each is logged when it begins and when it ends.
 * - A credential comes from a secret reference and is never logged; neither is the URL.
 */
export function composeMetrics(input: MetricsInput): ProcessMetrics {
  const { config, clock, log } = input;
  const settings = config.observability.metrics;
  const now = (): Date => clock.now();
  const stop = new AbortController();

  const statsd =
    settings.exporter === "statsd"
      ? { sender: udpSender(settings.host, settings.port), settings }
      : null;
  const statsdExporter =
    statsd === null
      ? null
      : createStatsdExporter({
          ...{ sender: statsd.sender, dialect: statsd.settings.dialect },
          prefix: statsd.settings.prefix,
        });
  const registry = new MetricRegistry({
    ...{ definitions: METRIC_CATALOGUE, now, rejectedMetric: REJECTED_METRIC },
    ...(statsdExporter === null ? {} : { onSample: statsdExporter.onSample }),
  });
  const setModes = (): void => {
    const modes = repositoriesByMode(input.configNow?.() ?? config);
    registry.replace("hail_repositories", [
      { labels: { write_mode: "live" }, value: modes.live },
      { labels: { write_mode: "shadow" }, value: modes.shadow },
    ]);
  };

  const push: Push | null =
    statsdExporter !== null
      ? { exporter: statsdExporter, everyMs: STATSD_EVERY_MS }
      : settings.exporter === "otlp"
        ? {
            exporter: otlpExporter(
              input,
              settings,
              registry,
              repositoriesByMode(config),
              stop.signal,
            ),
            everyMs: parseDuration(settings.interval),
          }
        : null;

  /** Resolves when `work` does or after `ms`, whichever is first. */
  const atMost = async (work: Promise<unknown>, ms: number): Promise<boolean> => {
    let timer: { cancel(): void } | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = clock.setTimer(() => {
        resolve(false);
      }, ms);
    });
    try {
      return await Promise.race([work.then(() => true), late]);
    } finally {
      timer?.cancel();
    }
  };

  const snapshots = outageLog(log, {
    failed: "metrics.snapshot.failed",
    recovered: "metrics.snapshot.recovered",
  });
  /** Sets the number of pull requests that are off for long. False when it could not be read: the last number stays. */
  const setLongOff = async (db: Pick<Db, "query">): Promise<boolean> => {
    const after = stopReminderMs(input.configNow?.() ?? config);
    try {
      const count = after === null ? null : await countLongOff(db, after / 1000);
      const points = count === null ? [] : [{ labels: {}, value: count }];
      registry.replace("hail_pull_requests_off_for_long", points);
      return true;
    } catch {
      return false;
    }
  };
  let reading: Promise<void> | null = null;
  let readAt = -Infinity;
  /** Copies the numbers that live in the database into the registry. One read at a time, whoever asks. */
  const refresh = async (db: Pick<Db, "query">): Promise<void> => {
    if (reading === null) {
      if (now().getTime() - readAt < REFRESH_EVERY_MS) return;
      const runner = {
        query: async (text: string, values: readonly unknown[]) =>
          (await db.query(text, values as readonly SqlParam[])).rows,
      };
      reading = readSnapshot({ runner, now })
        .then(async (snapshot) => {
          const counted = await setLongOff(db);
          applySnapshot(registry, snapshot);
          readAt = now().getTime();
          const sections = [...snapshot.unreadable, ...(counted ? [] : ["off"])];
          if (sections.length === 0) snapshots.succeeded();
          else snapshots.failed({ sections });
        })
        .finally(() => {
          reading = null;
        });
    }
    await atMost(reading, REFRESH_LIMIT_MS);
  };

  let closed = false;
  let timer: { cancel(): void } | undefined;
  let running: Promise<void> = Promise.resolve();
  let pushNow = (): Promise<void> => Promise.resolve();
  let server: MetricsServer | undefined;

  const startPush = ({ exporter, everyMs }: Push, db: Pick<Db, "query">): void => {
    pushNow = async () => {
      setModes();
      await refresh(db);
      await exporter.flush();
    };
    const arm = (): void => {
      if (closed) return;
      timer = clock.setTimer(() => {
        running = pushNow()
          .catch(() => undefined)
          .then(arm);
      }, everyMs);
    };
    // A process that ends by itself sends once, when it ends.
    if (input.staysUp)
      running = pushNow()
        .catch(() => undefined)
        .then(arm);
    else arm();
  };

  const startEndpoint = (db: Pick<Db, "query">): void => {
    if (settings.exporter !== "prometheus") return;
    const { host, path } = settings;
    const port = input.port ?? settings.port;
    const handler = createMetricsHandler({
      ...{ reader: registry, path, log },
      refresh: () => {
        setModes();
        return refresh(db);
      },
    });
    const outage = outageLog(log, {
      failed: "metrics.listen.failed",
      recovered: "metrics.listen.recovered",
    });
    const open = async (): Promise<void> => {
      try {
        server = await (input.listen ?? listenMetrics)(handler, { host, port });
        outage.succeeded();
        log.event("metrics.listening", { port: server.port });
      } catch (error) {
        const code = error instanceof Error && "code" in error ? String(error.code) : "unknown";
        outage.failed({ port, code });
        if (closed) return;
        timer = clock.setTimer(() => {
          running = open();
        }, LISTEN_RETRY_MS);
      }
    };
    running = open();
  };

  return {
    metrics: registry,
    start: (db) => {
      setModes();
      if (push !== null) startPush(push, db);
      else if (input.staysUp) startEndpoint(db);
      else if (settings.exporter === "prometheus") {
        log.event("metrics.endpoint.skipped", { reason: "ends-before-a-scrape" });
      }
    },
    close: async () => {
      closed = true;
      timer?.cancel();
      const last = running.then(async () => {
        await server?.close();
        await pushNow();
        await statsd?.sender.close();
      });
      const sent = await atMost(
        last.catch(() => undefined),
        FINAL_FLUSH_MS,
      );
      if (!sent) log.event("metrics.final-flush.cut-off", { limit_ms: FINAL_FLUSH_MS });
      // Whatever still runs is cut off, so it cannot hold the process open.
      stop.abort();
    },
  };
}
