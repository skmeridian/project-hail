import { z } from "zod";
import { isValidRepoSlug } from "../../util/threadKey.js";
import {
  argv,
  duration,
  envName,
  httpUrl,
  positiveInt,
  secretRef,
  size,
  text,
} from "./primitives.js";

/** One declared secret: a source URI, or a source with options. Checked in full by the secrets module. */
const declaration = z.union(
  [
    text,
    z.strictObject({
      source: text,
      ttl: duration.optional(),
      command: argv.optional(),
      pass_env: z.array(envName).optional(),
      timeout: duration.optional(),
    }),
  ],
  { error: "must be a source such as env:NAME, or a mapping with a source" },
);

/** Options of the secret stores reached over HTTP. Their own credentials are references to other secrets. */
const providers = z
  .strictObject({
    vault: z
      .strictObject({
        address: httpUrl,
        token: secretRef,
        namespace: text.optional(),
        allow_insecure: z.boolean().default(false),
      })
      .optional(),
    aws: z
      .strictObject({
        region: text,
        access_key_id: z.union([secretRef, text]).optional(),
        secret_access_key: secretRef.optional(),
        session_token: secretRef.optional(),
        endpoint: httpUrl.optional(),
      })
      .optional(),
    azure: z
      .strictObject({
        identity: z.enum(["managed", "client-credentials"]).default("managed"),
        tenant_id: z.union([secretRef, text]).optional(),
        client_id: z.union([secretRef, text]).optional(),
        client_secret: secretRef.optional(),
        dns_suffix: text.optional(),
      })
      .optional(),
    google: z
      .strictObject({
        identity: z.enum(["metadata", "service-account"]).default("metadata"),
        client_email: z.union([secretRef, text]).optional(),
        private_key: secretRef.optional(),
        endpoint: httpUrl.optional(),
      })
      .optional(),
  })
  .prefault({});

/**
 * The one place secrets are declared: a name mapped to where the secret
 * lives. Everything else refers to a name as `${secret:NAME}`. The key
 * `providers` is reserved for the options of HTTP secret stores.
 */
export const secrets = z.object({ providers }).catchall(declaration).prefault({});

const headers = z.record(text, z.union([secretRef, text])).default({});

const logSink = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("stdout") }),
  z.strictObject({
    type: z.literal("file"),
    path: text,
    max_size: size.default("50MB"),
    max_files: positiveInt.default(5),
  }),
  z.strictObject({ type: z.literal("otlp"), endpoint: httpUrl, headers }),
]);

const metrics = z
  .discriminatedUnion("exporter", [
    z.strictObject({ exporter: z.literal("none") }),
    z.strictObject({
      exporter: z.literal("prometheus"),
      /** The endpoint has no login, so it listens on this machine only unless told otherwise. */
      host: text.default("127.0.0.1"),
      /** A port of its own; `hail serve` never offers the metrics on the port that takes webhooks. */
      port: z.int().min(1).max(65535).default(9464),
      path: z
        .string()
        .regex(/^\/[^\s?#]*$/u, "must be a URL path such as /metrics")
        .default("/metrics"),
    }),
    z.strictObject({
      exporter: z.literal("otlp"),
      /** The receiver's base URL, or the full URL ending in `/v1/metrics`. */
      endpoint: httpUrl,
      headers,
      /** How often a process that keeps running sends. Every process also sends once before it ends. */
      interval: duration.default("60s"),
    }),
    z.strictObject({
      exporter: z.literal("statsd"),
      host: text.default("127.0.0.1"),
      port: z.int().min(1).max(65535).default(8125),
      dialect: z.enum(["statsd", "dogstatsd"]).default("statsd"),
      prefix: text.default("hail"),
    }),
  ])
  .prefault({ exporter: "none" });

/** Logs, metrics and traces. Backend-neutral: structured lines on stdout always work; everything else is optional. */
export const observability = z
  .strictObject({
    logs: z
      .strictObject({
        level: z.enum(["debug", "info", "warn", "error"]).default("info"),
        sinks: z
          .array(logSink)
          .min(1)
          .default([{ type: "stdout" }]),
      })
      .prefault({}),
    metrics,
    traces: z
      .strictObject({
        enabled: z.boolean().default(false),
        endpoint: httpUrl.optional(),
        headers,
        /** Share of new traces that are recorded, from 0 to 1. */
        sample_ratio: z.number().min(0).max(1).default(1),
      })
      .prefault({}),
  })
  .prefault({});

/** Deployment-supplied policy. Plugins can add or tighten rules; they cannot weaken a built-in one. */
export const policy = z
  .strictObject({
    /** Paths (relative to the configuration file) or package names of policy plugin modules. */
    plugins: z.array(text).default([]),
  })
  .prefault({});

/** Hot reload on long-lived hosts (`hail supervise`). Opt-in; not for serverless or container jobs. */
export const supervisor = z
  .strictObject({
    enabled: z.boolean().default(false),
    /** A file whose change announces a new build. Omitted: reload only on request. */
    version_file: text.optional(),
    poll_interval: duration.default("5s"),
    /** How long a new generation has to report healthy before it is stopped and the old one kept. */
    health_timeout: duration.default("2m"),
    /** How long a draining generation may finish its jobs before an operator is told. Its agents are never killed. */
    drain_timeout: duration.default("2h"),
    /** Run a self-test job in the new generation before it may claim. */
    self_test: z.boolean().default(true),
  })
  .prefault({});

/** Which of the listed repositories this instance serves, so two bots never act on the same one. */
export const routing = z
  .strictObject({
    /** Events for a repository not named here are dropped before any work. Omitted: every listed repository. */
    owned_repos: z
      .array(z.string().refine(isValidRepoSlug, "must be a repository path such as owner/name"))
      .optional(),
    /**
     * This instance's name in the repository ownership lease. It must be the
     * same after a restart (or the instance waits out its own old lease) and
     * different from every other instance that shares the database. Required
     * to run a worker; there is no default, because a generated id would
     * change on every start.
     */
    instance_id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]{0,62}$/u, "must be lowercase letters, digits, '.', '_' or '-'")
      .optional(),
    /**
     * How long an ownership lease lasts without renewal. A worker renews at a
     * third of it. After a crash another instance can take the repository
     * over only once this has passed, so it must exceed the slowest write.
     */
    lease_ttl: duration.default("5m"),
  })
  .prefault({});

/** What Hail does for one repository: act, only decide and log what it would do, or nothing. */
export const REPO_MODES = ["live", "shadow", "off"] as const;
