import { routeRepo } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import { createTryAdvisoryLock } from "../../core/advisoryLock.js";
import type { Db } from "../../core/db.js";
import { ownershipWriteFence } from "../../core/ownershipFence.js";
import { createProcessedEventStore } from "../../core/processedEventsPg.js";
import { PgJobStore } from "../../core/queue.js";
import { reapStaleLeasesTask, runTick } from "../../core/tick.js";
import type { TickReport } from "../../core/tick.js";
import type { ProcessedEventStore, TickTask } from "../../core/types.js";
import type { RepoRef } from "../../forge/types.js";
import { PgPollCursorStore, createPollTask } from "../../pipeline/poll/index.js";
import { createStateStores } from "../../pipeline/stores/index.js";
import { parseDuration } from "../../util/duration.js";
import { composeBase, requireServed } from "./base.js";
import type { ProcessBase } from "./base.js";
import { exhaustedNotice } from "./exhaustedNotice.js";
import { toQueueLimits } from "./host.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";

/** The processed-event record on the core database type; the store's own type is wider, its values are text and dates. */
export function processedEventsOn(db: Db): ProcessedEventStore {
  return createProcessedEventStore({ query: (text, values) => db.query(text, values) });
}

/** The served repositories (shadow and live alike) whose forge has polling enabled. */
export function polledRepos(config: HailConfig): RepoRef[] {
  return Object.values(config.repos)
    .filter((repo) => routeRepo(config, repo.slug) !== "drop")
    .filter((repo) => config.forges[repo.forge]?.polling.enabled === true)
    .map((repo) => ({ forgeId: repo.forge, slug: repo.slug }));
}

/** The queue of a process that runs no handler: it ingests and reaps, and any other write is refused. */
export function ingestQueueOf(config: HailConfig, db: Db): PgJobStore {
  return new PgJobStore(db, {
    fence: ownershipWriteFence(() => null),
    onExhausted: exhaustedNotice,
    ...toQueueLimits(config),
  });
}

/**
 * The scheduled upkeep of the queue. Every command that runs scheduled work
 * takes it from here, so no task exists in two versions.
 *
 * Invariant: it needs no ownership lease. A job is taken back only when its
 * holder has been silent for `jobs.lease`, and Postgres decides that anew for
 * each job, so any number of hosts may run it at once.
 */
export function queueTasksOf(config: HailConfig, { db }: Pick<ProcessBase, "db">): TickTask[] {
  const staleSeconds = Math.ceil(parseDuration(config.jobs.lease) / 1000);
  return [reapStaleLeasesTask(ingestQueueOf(config, db), staleSeconds)];
}

/**
 * The right to poll a repository, held as a lock in Postgres, so that every
 * command that polls shares it. The schema is part of the key: two
 * installations in one database do not wait for each other.
 */
function pollClaimOn(db: Db): (repoKey: string) => Promise<(() => Promise<void>) | null> {
  const lock = createTryAdvisoryLock(db);
  return async (repoKey) => {
    const { rows } = await db.query<{ schema: string }>("SELECT current_schema() AS schema");
    return lock(`poll:${rows[0]?.schema ?? ""}:${repoKey}`);
  };
}

/**
 * Polling ingest over the composed code hosts and the Postgres queue.
 *
 * Invariant: it only reads the forge, and only records deliveries and
 * enqueues jobs. It decides nothing, so it needs no ownership lease: two
 * hosts polling at once record each delivery once.
 *
 * @param isDue Which forges to poll in this pass. Default: every one.
 */
export function pollTaskOf(
  config: HailConfig,
  { forges, db }: ProcessBase,
  isDue: (forgeId: string) => boolean = () => true,
): TickTask {
  // Polling only ingests, which needs no lease; any other write from here is refused.
  const readOnly = ownershipWriteFence(() => null);
  return createPollTask({
    repos: () => polledRepos(config).filter((repo) => isDue(repo.forgeId)),
    sourceFor: (forgeId) => {
      const host = forges.get(forgeId);
      const labelAppliedBy = host.editHistory?.labelAppliedBy?.bind(host.editHistory);
      const stableId = host.repo.stableId?.bind(host.repo);
      return {
        listPrs: (repo, filter) => host.prs.list(repo, filter),
        getPr: (pr) => host.prs.get(pr),
        listComments: (target, options) => host.comments.list(target, options),
        listReviews: (pr) => host.reviews.list(pr),
        listThreads: (pr) => host.threads.list(pr),
        ...(stableId === undefined ? {} : { stableId }),
        ...(labelAppliedBy === undefined
          ? {}
          : {
              labelAppliedBy: async (pr, label) =>
                (await labelAppliedBy({ kind: "pr", ...pr }, label))?.actor ?? null,
            }),
      };
    },
    cursors: new PgPollCursorStore(db),
    // The handlers write the opt-ins; from here they are only read, by the same rule for shadow mode.
    optIns: createStateStores(db, forges, readOnly).optIns,
    jobs: ingestQueueOf(config, db),
    processedEvents: processedEventsOn(db),
    defaultForgeId: forges.defaultForgeId,
    claimRepo: pollClaimOn(db),
  });
}

/**
 * `hail poll --once`: one polling pass over every served repository whose
 * forge has polling enabled, and one of queue upkeep, then everything is closed.
 *
 * @throws {ComposeError} when there is nothing to poll or the process cannot be composed.
 */
export async function runPollOnce(
  config: HailConfig,
  runtime: HostRuntime,
  options: { readonly schema?: string } = {},
): Promise<TickReport> {
  requirePolled(config);
  const base = await composeBase(config, runtime, options);
  return untilStopped(base, runtime, (signal) =>
    runTick([pollTaskOf(config, base), ...queueTasksOf(config, base)], {
      ...{ capabilities: new Set(), clock: runtime.clock, log: base.log, signal },
    }),
  );
}

/** @throws {ComposeError} when nothing is served or nothing is polled. */
function requirePolled(config: HailConfig): string[] {
  requireServed(config);
  const forgeIds = [...new Set(polledRepos(config).map((repo) => repo.forgeId))];
  if (forgeIds.length === 0) {
    throw new ComposeError(
      "no served repository is on a forge with polling enabled (forges.*.polling.enabled)",
    );
  }
  return forgeIds;
}

/**
 * `hail poll`: polls each forge, waits `forges.*.polling.interval` after the
 * pass has ended, and polls it again, until a stop request.
 *
 * Invariants:
 * - Each pass is the pass of `hail poll --once`. What was seen is in
 *   Postgres; in memory is only when a forge is next due, so a process that
 *   dies loses nothing, and one that starts polls at once.
 * - Passes follow each other and never overlap. A repository that another
 *   process is polling at that moment is left out of the pass.
 * - A pass that fails is logged and ends nothing: the next one tries again.
 *
 * @throws {ComposeError} when there is nothing to poll or the process cannot be composed.
 */
export async function runPollLoop(
  config: HailConfig,
  runtime: HostRuntime,
  options: { readonly schema?: string } = {},
): Promise<void> {
  const nextAt = new Map(requirePolled(config).map((forgeId) => [forgeId, 0]));
  const { clock } = runtime;
  const base = await composeBase(config, runtime, options);
  const intervals = [...nextAt.keys()].map((forgeId) => ({
    ...{ forge: forgeId, interval: config.forges[forgeId]?.polling.interval ?? null },
  }));
  base.log.event("poll.started", { repos: polledRepos(config).length, forges: intervals });
  await untilStopped(base, runtime, async (signal) => {
    while (!signal.aborted) {
      const now = clock.now().getTime();
      const due = new Set([...nextAt].filter(([, at]) => at <= now).map(([forgeId]) => forgeId));
      // A timer may fire a moment early; then nothing is due yet and the rest is waited out.
      if (due.size > 0) {
        const poll = pollTaskOf(config, base, (forgeId) => due.has(forgeId));
        await runTick([poll, ...queueTasksOf(config, base)], {
          ...{ capabilities: new Set(), clock, log: base.log, signal },
        });
        const ended = clock.now().getTime();
        for (const forgeId of due) {
          const interval = config.forges[forgeId]?.polling.interval;
          if (interval !== undefined) nextAt.set(forgeId, ended + parseDuration(interval));
        }
      }
      // Only a stop request ends the wait early, and the loop looks at that itself.
      const wait = Math.max(0, Math.min(...nextAt.values()) - clock.now().getTime());
      await clock.sleep(wait, signal).catch(() => undefined);
    }
  });
}

/** Runs `work`, then closes the database. A stop request aborts the signal: work ends before the next task or repository. */
async function untilStopped<T>(
  base: ProcessBase,
  runtime: HostRuntime,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  const removeStop = runtime.onStop(() => {
    stop.abort();
  });
  try {
    return await work(stop.signal);
  } finally {
    removeStop();
    await base.db.close().catch(() => undefined);
  }
}
