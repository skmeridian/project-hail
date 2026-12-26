import { secretDeclarations } from "../../config/checks/secrets.js";
import { tryParseSize } from "../../config/schema/primitives.js";
import type { HailConfig } from "../../config/types.js";
import { DEFAULT_JANITOR_POLICY } from "../../core/janitorTypes.js";
import type { JanitorPolicy } from "../../core/janitorTypes.js";
import { DEFAULT_RETENTION_DAYS } from "../../core/retention.js";
import type { MemoryGatePolicy } from "../../core/memoryGate.js";
import type { RetentionDays } from "../../core/retention.js";
import { DEFAULT_RETRY_POLICY } from "../../core/retry.js";
import type { RetryPolicy } from "../../core/retry.js";
import type { ClaimLimits, RepoClaimLimits } from "../../core/types.js";
import type { JobStoreOptions } from "../../core/storeTypes.js";
import type { WorkerCaps } from "../../core/workerLoop.js";
import type { SecretDeclaration } from "../../secrets/index.js";
import { parseDuration } from "../../util/duration.js";
import { foldRepoSlug } from "../../util/threadKey.js";

const DAY_MS = 86_400_000;

/** A validated size in bytes. The loader has already accepted the text, so a failure here is a bug. */
export function bytes(size: string): number {
  const value = tryParseSize(size);
  if (value === null) throw new Error("a size the loader accepted could not be parsed");
  return value;
}

/** Whole days of a duration, rounded up so data is never dropped earlier than configured. */
const days = (duration: string): number => Math.ceil(parseDuration(duration) / DAY_MS);

/**
 * Maps `workspace`, `cleanup` and the job lease onto the janitor's policy. Settings the
 * configuration does not have (owner-gone grace, release retry, host-gone
 * age, log and dependency-store limits) keep the janitor's defaults.
 */
export function toJanitorPolicy(config: HailConfig): JanitorPolicy {
  const { workspace, cleanup } = config;
  return {
    ...DEFAULT_JANITOR_POLICY,
    runLostAfterMs: parseDuration(config.jobs.lease),
    orphanGraceMs: parseDuration(cleanup.orphan_grace),
    transcripts: {
      maxAgeMs: parseDuration(cleanup.transcripts.max_age),
      maxTotalBytes: bytes(cleanup.transcripts.max_total_size),
      maxFileBytes: bytes(cleanup.transcripts.max_file_size),
    },
    cache: {
      ...DEFAULT_JANITOR_POLICY.cache,
      maxTotalBytes: workspace.cache.enabled ? bytes(workspace.cache.max_size) : 0,
    },
    disk: { maxBytes: bytes(workspace.max_disk), minFreeBytes: bytes(workspace.min_free_disk) },
  };
}

/** Maps `retention` onto the days each table's finished rows are kept. Resource rows keep the default. */
export function toRetentionDays(config: HailConfig): RetentionDays {
  const { retention } = config;
  return {
    ...DEFAULT_RETENTION_DAYS,
    delivery: days(retention.deliveries),
    job: days(retention.jobs),
    agentRun: days(retention.agent_runs),
    effect: days(retention.effects),
    audit: days(retention.audit),
    shadowCommit: days(retention.shadow_commits),
    shadowPatch: days(retention.shadow_patches),
    usage: days(retention.usage),
    preservedWork: days(retention.preserved_work),
    closedPullRequest: days(retention.closed_pull_requests),
  };
}

/** Maps `jobs` onto the queue's own bounds: the same numbers {@link toRetryPolicy} gives the worker. */
export function toQueueLimits(
  config: HailConfig,
): Required<Pick<JobStoreOptions, "maxAttempts" | "maxRequeues">> {
  return { maxAttempts: config.jobs.max_attempts, maxRequeues: config.jobs.max_deferrals };
}

/** Maps `jobs` onto the retry policy: attempts, backoff, and the bound on re-queues that spend no attempt. */
export function toRetryPolicy(config: HailConfig): RetryPolicy {
  const { jobs } = config;
  return {
    ...DEFAULT_RETRY_POLICY,
    maxAttempts: jobs.max_attempts,
    backoffStepSeconds: Math.ceil(parseDuration(jobs.backoff_base) / 1000),
    backoffCapSeconds: Math.ceil(parseDuration(jobs.backoff_max) / 1000),
    maxNotNowRequeues: jobs.max_deferrals,
  };
}

/**
 * How a configured repository is named in the queue, which is the way thread
 * keys name it: in the forge's canonical letter case, with the forge id
 * unless it is the default forge.
 */
export function claimKeyOf(config: HailConfig, slug: string, forge: string): string {
  const name = foldRepoSlug(slug, "insensitive");
  return forge === config.default_forge ? name : `${name}@${forge}`;
}

/**
 * Maps `jobs.max_heavy_jobs` and each repository's `queue` section onto the
 * limits of a claim, by {@link claimKeyOf}.
 */
export function toClaimLimits(config: HailConfig): ClaimLimits {
  const perRepo: Record<string, RepoClaimLimits> = {};
  for (const [slug, { forge, queue }] of Object.entries(config.repos)) {
    perRepo[claimKeyOf(config, slug, forge)] = { heavy: queue.max_working, sync: queue.max_sync };
  }
  // A job for a repository that is no longer configured ends at once in its handler.
  return {
    heavyTotal: config.jobs.max_heavy_jobs,
    defaultRepo: { heavy: 1, sync: 1 },
    perRepo,
  };
}

/**
 * Maps `jobs` onto the worker's caps. `total` bounds heavy and short jobs
 * together, so it is the sum: a full heavy lane then still leaves every
 * short slot the configuration promises.
 */
export function toWorkerCaps(config: HailConfig): WorkerCaps {
  const { concurrency, short_concurrency } = config.jobs;
  return { total: concurrency + short_concurrency, long: concurrency };
}

/** Maps `jobs.min_free_memory` onto the memory gate. */
export function toMemoryGate(config: HailConfig): MemoryGatePolicy {
  return { minAvailableBytes: bytes(config.jobs.min_free_memory) };
}

/** The declared secrets, as the secret resolver takes them. Names and sources only. */
export function toSecretDeclarations(config: HailConfig): SecretDeclaration[] {
  return secretDeclarations(config.secrets);
}

/** The policy plugins to load and the directory their relative paths resolve against. */
export function toPolicyPlugins(
  config: HailConfig,
  configDir: string,
): { readonly entries: readonly string[]; readonly baseDir: string } {
  return { entries: config.policy.plugins, baseDir: configDir };
}
