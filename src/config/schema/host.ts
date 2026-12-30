import { z } from "zod";
import { count, duration, positiveInt, size, text } from "./primitives.js";
import { tryParseDuration } from "../../util/duration.js";
import { isValidRepoSlug } from "../../util/threadKey.js";

const websiteReaders = z
  .array(
    z.strictObject({
      accounts: z
        .array(z.string().regex(/^\d{1,20}$/u, "must be an account id of at most 20 digits"))
        .min(1)
        .max(200),
      repos: z.union([
        z.literal("all"),
        z.array(z.string().refine(isValidRepoSlug, "must be a repository as under repos")).min(1),
      ]),
    }),
  )
  .min(1)
  .max(100);

/** Optional destinations and account-specific views for the status site. */
export const website = z.strictObject({
  /** What a person may change on the website, and whether Hail follows signed requests from it. */
  changes: z
    .strictObject({
      enabled: z.boolean().default(false),
      /** The public keys of the website, `ed25519-public:` and the key in base64url. Two, so that a key can be replaced. */
      public_keys: z
        .array(
          z
            .string()
            .regex(
              /^ed25519-public:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u,
              "must be ed25519-public: and the key in base64url",
            ),
        )
        .max(2)
        .default([]),
      /** Account ids of people who may request a change. Their code-host rights are checked when it is applied. */
      accounts: z
        .array(z.string().regex(/^\d{1,20}$/u, "must be an account id of at most 20 digits"))
        .max(200)
        .default([]),
      /** How far each limit can be raised, by path. Without an entry it can only be lowered. */
      max: z.record(z.string(), z.union([z.number().positive(), duration])).optional(),
      /** Settings that ask a person, by path, which the website may make looser than the file. */
      loosen: z.array(z.string()).optional(),
      /** The models that each agent may get, by agent. */
      models: z.record(z.string(), z.array(text)).optional(),
    })
    .optional(),
  push: z
    .strictObject({
      url: z
        .string()
        .url()
        .refine((value) => {
          try {
            const url = new URL(value);
            return (
              url.protocol === "https:" &&
              url.username === "" &&
              url.password === "" &&
              url.search === "" &&
              url.hash === ""
            );
          } catch {
            return false;
          }
        }, "must be an HTTPS URL without user, password, query or fragment"),
      every: duration
        .refine((value) => {
          const ms = tryParseDuration(value);
          return ms !== null && ms % 1000 === 0 && ms >= 2 * 60_000 && ms <= 30 * 60_000;
        }, "must be from 2m to 30m in whole seconds")
        .default("2m"),
      readers: websiteReaders,
    })
    .optional(),
  local: z
    .strictObject({
      origin: z.string().refine((value) => {
        try {
          const url = new URL(value);
          return (
            url.origin === value &&
            url.username === "" &&
            url.password === "" &&
            url.search === "" &&
            url.hash === "" &&
            (url.protocol === "https:" ||
              (url.protocol === "http:" && url.hostname === "localhost" && url.port !== ""))
          );
        } catch {
          return false;
        }
      }, "must be an HTTPS origin or http://localhost:<port>"),
      readers: websiteReaders,
    })
    .optional(),
});

/**
 * Where agent work happens on disk. Local disk is cache and scratch only:
 * everything here may vanish between jobs and the system still converges.
 */
export const workspace = z
  .strictObject({
    /** The work root, an existing directory. A worker that takes agent jobs does not start without it. */
    root: text.optional(),
    /**
     * The host root: where Hail keeps what agents must never write (the git
     * object cache, seals, transcripts). It must not be the work root, inside
     * it, or around it. Required before any role gets a writable workspace.
     */
    host_root: text.optional(),
    /**
     * True: run roles that write a workspace even though the start-up check
     * could not show that agents are kept out of the host root. A change
     * there is then detected after the fact, not prevented. Off by default;
     * turning it on is an explicit acceptance of that weaker guarantee.
     */
    accept_detection_only: z.boolean().default(false),
    /** Accept that run_as processes may read mounted Windows files or start Windows programs under WSL. */
    accept_windows_access: z.boolean().default(false),
    /**
     * Run agent processes, and every command that runs a pull request's code,
     * as this Linux user through `sudo -n -u`. Absent: they run as the worker,
     * as before. The user is an account name, never a uid, so it cannot be read
     * as a flag. Windows and macOS ignore nothing: a worker there refuses to
     * start while this is set.
     */
    run_as: z
      .strictObject({
        user: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/u, "must be a Linux account name"),
        via: z.literal("sudo"),
      })
      .optional(),
    /** `ephemeral`: one checkout per job, removed when the job ends. `per-thread`: kept per pull request for `ttl`. */
    mode: z.enum(["ephemeral", "per-thread"]).default("ephemeral"),
    ttl: duration.default("24h"),
    /** The most disk the work root may use. The janitor enforces it. */
    max_disk: size.default("20GB"),
    /** Below this much free disk, no agent job is claimed. */
    min_free_disk: size.default("2GB"),
    /** The shared git object cache that makes ephemeral checkouts fast. */
    cache: z
      .strictObject({
        enabled: z.boolean().default(true),
        max_size: size.default("5GB"),
      })
      .prefault({}),
  })
  .prefault({});

/** Installation-wide worker availability. */
export const worker = z
  .strictObject({
    /** Set only when a service or scheduler intentionally starts workers intermittently. */
    scheduled: z.boolean().default(false),
  })
  .prefault({});

/** What the janitor removes and when. */
export const cleanup = z
  .strictObject({
    on_worker_start: z.boolean().default(true),
    /** Anything under the work root that the ledger does not know is removed once it is this old. */
    orphan_grace: duration.default("1h"),
    transcripts: z
      .strictObject({
        /** The most one transcript may grow to; beyond it only how the run ended is still written. */
        max_file_size: size.default("20MB"),
        /** Long enough that a log of Friday evening is still there on Monday. */
        max_age: duration.default("3d"),
        max_total_size: size.default("1GB"),
      })
      .prefault({}),
    /** Rows or resources handled per pass, so one run stays short. */
    batch_size: positiveInt.default(500),
  })
  .prefault({});

/** How long finished rows are kept in the database. */
export const retention = z
  .strictObject({
    deliveries: duration.default("14d"),
    jobs: duration.default("30d"),
    agent_runs: duration.default("30d"),
    effects: duration.default("90d"),
    audit: duration.default("365d"),
    /** Commits a fix made in shadow mode. They hold content of the repository. */
    shadow_commits: duration.default("7d"),
    /** The patches of those commits, for a person, counted from the time the pull request closed. */
    shadow_patches: duration.default("14d"),
    usage: duration.default("400d"),
    /** Patches of interrupted agent runs. Paid work: take what you want to keep before it goes. */
    preserved_work: duration.default("30d"),
    /** Counted from the closing. Then the pull request is forgotten, but not its limits or a hold in force. */
    closed_pull_requests: duration.default("180d"),
  })
  .prefault({});

/** Queue and worker settings. */
export const jobs = z
  .strictObject({
    /** How long work with no next human action may stay still before doctor alerts. `0`: off. */
    stuck_after: z
      .union([
        z.literal(0),
        z.literal("0"),
        duration.refine((value) => {
          const milliseconds = tryParseDuration(value);
          return (
            milliseconds !== null &&
            milliseconds >= 60 * 60_000 &&
            milliseconds <= 14 * 24 * 60 * 60_000
          );
        }, "must be from 1h to 14d, or 0"),
      ])
      .default("1d"),
    /** Heavy jobs one worker runs at a time: agent runs, security scans, measuring a change. */
    concurrency: positiveInt.default(2),
    /**
     * Heavy jobs all workers together run at a time, over all repositories.
     * Counted in the database, so adding a worker does not raise it.
     */
    max_heavy_jobs: positiveInt.default(8),
    /** Short jobs (routing, gate, merge, notices) one worker runs at a time. */
    short_concurrency: positiveInt.default(4),
    /**
     * Memory that must be free before a worker that already runs a heavy
     * job starts another one. Short jobs are never held back by it.
     */
    min_free_memory: size.default("2GB"),
    /** A claimed job with no heartbeat for this long is reaped. */
    lease: duration.default("5m"),
    heartbeat: duration.default("30s"),
    /** Attempts for a transient failure before the job fails with one notice. */
    max_attempts: positiveInt.default(6),
    /** Re-queues that spend no attempt (rate limit, paused runners) before the job stops with one notice. */
    max_deferrals: positiveInt.default(200),
    backoff_base: duration.default("45s"),
    backoff_max: duration.default("5m"),
    /** A step waits this long while no worker that can run it is running before the pull request says so. */
    notify_no_worker_after: duration.default("30m"),
    /** The same while such workers run and none is free. An agent may work for more than an hour. */
    notify_busy_after: duration.default("2h"),
  })
  .prefault({});

/** Recovery from lost events: re-derive what should be queued. */
export const reconcile = z
  .strictObject({
    enabled: z.boolean().default(true),
    lookback: duration.default("24h"),
    /** Leave a pull request alone for this long after its last event. */
    settle: duration.default("2m"),
  })
  .prefault({});

/** Limits on what the bot posts. Everything outbound also passes the redactor. */
export const notices = z
  .strictObject({
    max_size: size.default("48KB"),
    /** The most untrusted text quoted into one notice. */
    quote_limit: size.default("4KB"),
    /** Retries when a notice could not be posted. */
    post_attempts: count.default(3),
    /** After how long people are reminded once of a hold by comment that still stands. `0`: never. */
    stop_reminder: z.union([z.literal(0), z.literal("0"), duration]).default("3d"),
  })
  .prefault({});
