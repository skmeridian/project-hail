import { randomUUID } from "node:crypto";

import { loadConfig } from "../../config/load.js";
import type { ConfigOrigin } from "../../config/load.js";
import { routeRepo } from "../../config/resolve.js";
import type { HailConfig } from "../../config/types.js";
import { createTryAdvisoryLock } from "../../core/advisoryLock.js";
import type { Db, SqlParam } from "../../core/db.js";
import { ownershipWriteFence } from "../../core/ownershipFence.js";
import { createProcessedEventStore } from "../../core/processedEventsPg.js";
import { PgJobStore } from "../../core/queue.js";
import { agreementName, heldRepoId } from "../../core/repoAgreements.js";
import { retentionRules } from "../../core/retention.js";
import { retentionTask } from "../../core/retentionTask.js";
import { PgSiteChangeStore } from "../../core/siteChanges.js";
import { readSiteTree } from "../../core/siteTree.js";
import { reapStaleLeasesTask, runTick } from "../../core/tick.js";
import type { TickReport } from "../../core/tick.js";
import { PgTickSchedule } from "../../core/tickSchedule.js";
import type { ScheduledTask } from "../../core/tickSchedule.js";
import type { ProcessedEventStore, TickTask } from "../../core/types.js";
import { prRefFromThreadKey } from "../../forge/types.js";
import type { RepoRef } from "../../forge/types.js";
import {
  PgPollCursorStore,
  UNSEEN_AFTER_SECONDS,
  POLL_TASK_ID,
  createPollTask,
  createUnseenTask,
  takeUnseen,
  createIssuePollTask,
  issuePollRows,
} from "../../pipeline/poll/index.js";
import { createPgBuildItemStore } from "../../core/buildItemsPg.js";
import { PgLeftBranches } from "../../core/leftBranches.js";
import { createLeftBranchesTask } from "../../pipeline/handlers/leftBranches.js";
import {
  CLEAR_LOOK_EVERY_MS,
  clearToMerge,
  createClearLookTask,
} from "../../pipeline/clearLookTask.js";
import {
  BUILD_LOOK_EVERY_MS,
  createBuildLookTask,
  dueIssues,
  knownRepos,
} from "../../pipeline/buildLookTask.js";
import { createReconcileTask } from "../../pipeline/reconcileTask.js";
import { lookNow } from "../../pipeline/handlers/mergeTurn.js";
import { createEventArrivalTask, EVENT_ARRIVAL_EVERY_MS } from "../../pipeline/eventArrivalTask.js";
import { PgEventArrivalStore } from "../../core/eventArrivalStore.js";
import { createHoldReminderTask, dueReminders } from "../../pipeline/holdReminderTask.js";
import { createStateStores } from "../../pipeline/stores/index.js";
import { parseDuration } from "../../util/duration.js";
import { composeBase, requireServed } from "./base.js";
import { writeModeFor } from "./forges.js";
import type { ProcessBase } from "./base.js";
import { exhaustedNotice } from "./exhaustedNotice.js";
import { toQueueLimits, toRetentionDays } from "./host.js";
import { composeMetrics } from "./metrics.js";
import { ComposeError } from "./runtime.js";
import type { HostRuntime } from "./runtime.js";
import { requestReserve } from "./requestReserve.js";
import {
  SITE_CHANGES_EVERY_MS,
  SITE_CHANGES_TASK_ID,
  createSiteChangesTask,
} from "./siteChangesTask.js";
import type { SettingsFile } from "./siteChangesTask.js";
import { stopReminderMs } from "./stopReminder.js";

/** The processed-event record on the core database type; the store's own type is wider, its values are text and dates. */
export function processedEventsOn(db: Db): ProcessedEventStore {
  return createProcessedEventStore({ query: (text, values) => db.query(text, values) });
}

/** The served repositories, shadow and live alike. */
function servedRefs(config: HailConfig): RepoRef[] {
  return Object.values(config.repos)
    .filter((repo) => routeRepo(config, repo.slug) !== "drop")
    .map((repo) => ({ forgeId: repo.forge, slug: repo.slug }));
}

/** The served repositories whose forge has polling enabled. */
export function polledRepos(config: HailConfig): RepoRef[] {
  return servedRefs(config).filter(
    ({ forgeId }) => config.forges[forgeId]?.polling.enabled === true,
  );
}

/** What scheduled work stands on. */
type TaskBase = Pick<ProcessBase, "db" | "forges" | "log">;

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

/** Database retention as the configuration sets it (`retention`, `cleanup.batch_size`). */
export function retentionTaskOf(config: HailConfig, { db }: Pick<ProcessBase, "db">): TickTask {
  // The rules pass dates and numbers only, which is what the driver accepts.
  const rows = {
    query: (text: string, values: unknown[] = []) => db.query(text, values as readonly SqlParam[]),
  };
  return retentionTask(rows, retentionRules(toRetentionDays(config)), config.cleanup.batch_size);
}

/** The configuration file again, as it is on disk when it is called. */
export function settingsFileOf(
  { env, files }: Pick<HostRuntime, "env" | "files">,
  origin?: ConfigOrigin,
): SettingsFile {
  const from = origin?.kind === "file" ? { path: origin.path } : {};
  return () => loadConfig({ env, files, ...from });
}

/** The changes that people made on the website, where the file allows any. */
export function siteChangeTasksOf(
  config: HailConfig,
  { db, forges }: TaskBase,
  file: SettingsFile | undefined,
): TickTask[] {
  const { push, local, changes } = config.website ?? {};
  if (file === undefined || (push ?? local) === undefined || changes?.enabled !== true) return [];
  if (changes.public_keys.length === 0) return [];
  return [
    createSiteChangesTask({
      ...{ file, store: new PgSiteChangeStore(db), tree: () => readSiteTree(db) },
      async repoIdOf(repo) {
        const id = (await forges.get(repo.forgeId).repo.stableId?.(repo)) ?? null;
        if (id === null) throw new Error("this code host gave no id");
        return id;
      },
      async lookAgain(threadKey, head) {
        const { forgeId, slug } = prRefFromThreadKey(threadKey, forges.defaultForgeId)?.repo ?? {};
        if (forgeId === undefined || slug === undefined) return;
        const id = `tick:${threadKey}:${SITE_CHANGES_TASK_ID}:${randomUUID()}`;
        await ingestQueueOf(config, db).ingest(
          {
            deliveryId: forgeId === forges.defaultForgeId ? id : `${forgeId}:${id}`,
            ...{ forgeId, event: "tick", action: SITE_CHANGES_TASK_ID, repo: slug, payload: {} },
          },
          [lookNow(threadKey, head)],
        );
      },
      async permissionOf(repo, id) {
        const lookup = forges.get(repo.forgeId).permissionLookup;
        if (lookup === undefined) throw new Error("this code host tells no rights");
        return lookup.permissionOf(repo, { id, login: "" });
      },
    }),
  ];
}

/**
 * Asks the code host about open pull requests nothing has touched for a day.
 * It covers every served repository: polling loses a closing as well when its
 * cursor starts anew.
 */
export function unseenTaskOf(config: HailConfig, { forges, db }: TaskBase): TickTask {
  const { defaultForgeId } = forges;
  return createUnseenTask({
    repos: servedRefs(config),
    take: (repos) => takeUnseen(db, repos, defaultForgeId, UNSEEN_AFTER_SECONDS),
    getPr: (pr) => forges.get(pr.repo.forgeId).prs.get(pr),
    stableId: async (repo) => (await forges.get(repo.forgeId).repo.stableId?.(repo)) ?? null,
    jobs: ingestQueueOf(config, db),
    defaultForgeId,
  });
}

/**
 * Looks for open, opted-in pull requests nobody works on, in every served
 * repository; nothing while `reconcile.enabled` is off. The look itself is a
 * job, done by whichever worker holds the repository.
 */
export function reconcileTasksOf(config: HailConfig, { forges, db }: TaskBase): TickTask[] {
  if (!config.reconcile.enabled) return [];
  const { defaultForgeId } = forges;
  const jobs = ingestQueueOf(config, db);
  return [createReconcileTask({ repos: servedRefs(config), jobs, defaultForgeId })];
}

/**
 * The look for a hold by comment that was forgotten: one reminder after
 * `notices.stop_reminder`, and no task when that is `0`.
 */
export function holdReminderTasksOf(config: HailConfig, { forges, db }: TaskBase): TickTask[] {
  const after = stopReminderMs(config);
  if (after === null) return [];
  const { defaultForgeId } = forges;
  const seconds = Math.ceil(after / 1000);
  const modeOf = writeModeFor(config);
  const repos = servedRefs(config).map((ref) => ({ ref, shadow: modeOf(ref) !== "live" }));
  return [
    createHoldReminderTask({
      due: () => dueReminders(db, repos, defaultForgeId, seconds),
      jobs: ingestQueueOf(config, db),
      defaultForgeId,
    }),
  ];
}

/**
 * The regular look at pull requests that another merger may merge on Hail's
 * check (`checks.publish.clear`). No task when no live repository names one.
 */
export function clearLookTasksOf(config: HailConfig, { forges, db }: TaskBase): TickTask[] {
  const modeOf = writeModeFor(config);
  const repos = servedRefs(config).filter((ref) => {
    const publish = config.repos[ref.slug]?.checks.publish;
    return publish?.enabled === true && publish.clear !== undefined && modeOf(ref) === "live";
  });
  if (repos.length === 0) return [];
  const { defaultForgeId } = forges;
  return [
    createClearLookTask({
      due: () => clearToMerge(db, repos, defaultForgeId),
      jobs: ingestQueueOf(config, db),
      defaultForgeId,
    }),
  ];
}

/** Reads the lists of labelled issues, one task per code host. */
export function issuePollTasksOf(config: HailConfig, { forges, db }: TaskBase): ScheduledTask[] {
  const byForge = new Map<string, { ref: RepoRef; label: string }[]>();
  for (const ref of servedRefs(config)) {
    const build = config.repos[ref.slug]?.build;
    if (build?.enabled !== true) continue;
    byForge.set(ref.forgeId, [...(byForge.get(ref.forgeId) ?? []), { ref, label: build.label }]);
  }
  return [...byForge].flatMap(([forgeId, repos]) => {
    const host = forges.get(forgeId);
    const { issueSource: source } = host;
    if (source === undefined || host.repo.stableId === undefined) return [];
    const polling = config.forges[forgeId]?.polling;
    const task = createIssuePollTask({
      ...{ forgeId, repos, source, defaultForgeId: forges.defaultForgeId },
      stableId: (repo) => host.repo.stableId?.(repo) ?? Promise.resolve(null),
      rows: (repoId, listed) => issuePollRows(db, forgeId, repoId, listed),
      jobs: ingestQueueOf(config, db),
    });
    const everyMs = polling?.enabled === true ? parseDuration(polling.interval) : ISSUE_POLL_MS;
    return [{ task, everyMs }];
  });
}

/** The pace of the net under the webhooks. */
const ISSUE_POLL_MS = 15 * 60_000;

/**
 * The regular look at issues that wait, in live repositories that build.
 * Where building was switched off, a pull request that Hail opened is still
 * followed to its end; without one, nothing is asked there.
 */
export function buildLookTasksOf(config: HailConfig, { forges, db }: TaskBase): TickTask[] {
  const modeOf = writeModeFor(config);
  const repos = servedRefs(config).flatMap((ref) => {
    const build = config.repos[ref.slug]?.build;
    return build !== undefined && modeOf(ref) === "live"
      ? [{ ref, maxOpenPrs: build.max_open_prs, endsOnly: !build.enabled }]
      : [];
  });
  if (repos.length === 0) return [];
  return [
    createBuildLookTask({
      due: async () => {
        const idOf = async (ref: RepoRef) =>
          (await forges.get(ref.forgeId).repo.stableId?.(ref)) ?? null;
        const items = createPgBuildItemStore(db);
        const begun = new Set<string>();
        for (const forge of new Set(repos.flatMap((r) => (r.endsOnly ? [r.ref.forgeId] : []))))
          if ((await items.begun(forge)).length > 0) begun.add(forge);
        const asked = repos.filter((r) => !r.endsOnly || begun.has(r.ref.forgeId));
        const { known, unread } = await knownRepos(asked, idOf);
        return { issues: await dueIssues(db, known), unread };
      },
      jobs: ingestQueueOf(config, db),
      defaultForgeId: forges.defaultForgeId,
    }),
  ];
}

/**
 * The right to poll a repository, held as a lock in Postgres, so that every
 * process that polls shares it. The schema is part of the key: two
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
 * Polling ingest over the composed code hosts and the Postgres queue: one
 * task for each forge that is polled, due every `forges.*.polling.interval`.
 *
 * Invariant: it only reads the forge, and only records deliveries and
 * enqueues jobs. It decides nothing, so it needs no ownership lease: two
 * hosts polling at once record each delivery once.
 */
export function pollTasksOf(config: HailConfig, base: TaskBase): ScheduledTask[] {
  const polled = polledRepos(config);
  return Object.entries(config.forges).flatMap(([forgeId, { polling }]) => {
    const repos = polled.filter((repo) => repo.forgeId === forgeId);
    if (repos.length === 0) return [];
    const task = { ...pollTaskOf(repos, config, base), id: `${POLL_TASK_ID}:${forgeId}` };
    return [{ task, everyMs: parseDuration(polling.interval) }];
  });
}

function pollTaskOf(
  repos: readonly RepoRef[],
  config: HailConfig,
  { forges, db, log }: TaskBase,
): TickTask {
  const reserve = requestReserve(config, forges, log);
  // Polling only ingests, which needs no lease; any other write from here is refused.
  const readOnly = ownershipWriteFence(() => null);
  return createPollTask({
    repos: () => repos,
    sourceFor: (forgeId) => {
      const host = forges.get(forgeId);
      const labelAppliedBy = host.editHistory?.labelAppliedBy?.bind(host.editHistory);
      const stableId = host.repo.stableId?.bind(host.repo);
      return {
        listPrs: async (repo, filter) => {
          await reserve.beforePoll(repo);
          return host.prs.list(repo, filter);
        },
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
    heldId: (repo) => heldRepoId(db, agreementName(repo)),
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
  requireServed(config);
  if (polledRepos(config).length === 0) {
    throw new ComposeError(
      "no served repository is on a forge with polling enabled (forges.*.polling.enabled)",
    );
  }
  const base = await composeBase(config, runtime, options);
  const polls = pollTasksOf(config, base).map(({ task }) => task);
  return runTasks("poll", config, base, runtime, [...polls, ...queueTasksOf(config, base)]);
}

/**
 * `hail tick`: everything that needs a schedule, once, then everything is
 * closed: polling where a forge has it enabled, queue upkeep, the look for
 * closings nobody saw and for lost work, reminders of a hold, and database
 * retention. A new kind of scheduled work is added here.
 *
 * Invariant: every task is idempotent and safe to run at the same time on
 * several hosts, so a tick may come late, twice or not at all.
 *
 * @throws {ComposeError} when the process cannot be composed.
 */
export async function runScheduled(
  config: HailConfig,
  runtime: HostRuntime,
  options: { readonly schema?: string; readonly origin?: ConfigOrigin } = {},
): Promise<TickReport> {
  const base = await composeBase(config, runtime, options);
  return runTasks("tick", config, base, runtime, [
    ...siteChangeTasksOf(config, base, settingsFileOf(runtime, options.origin)),
    ...pollTasksOf(config, base).map(({ task }) => task),
    ...queueTasksOf(config, base),
    unseenTaskOf(config, base),
    ...reconcileTasksOf(config, base),
    ...holdReminderTasksOf(config, base),
    ...clearLookTasksOf(config, base),
    ...buildLookTasksOf(config, base),
    ...leftBranchTasksOf(config, base),
    ...eventArrivalTasksOf(config, base),
    ...issuePollTasksOf(config, base).map(({ task }) => task),
    retentionTaskOf(config, base),
  ]);
}

const HOUR_MS = 60 * 60_000;

/** Wherever Hail may write, also where building was switched off since. */
export function leftBranchTasksOf(config: HailConfig, { forges, db }: TaskBase): TickTask[] {
  const modeOf = writeModeFor(config);
  const repos = servedRefs(config).filter((ref) => modeOf(ref) === "live");
  if (repos.length === 0) return [];
  const store = new PgLeftBranches(db);
  return [createLeftBranchesTask({ repos, store, hostOf: (forgeId) => forges.get(forgeId) })];
}

/** Of the code hosts that send events and tell what became of them: today GitHub with an App. */
export function eventArrivalTasksOf(config: HailConfig, { forges, db, log }: TaskBase): TickTask[] {
  const sources = Object.entries(config.forges)
    .filter(
      ([forgeId, forge]) =>
        forge.webhook.enabled && forges.get(forgeId).webhooks.recentDeliveries !== undefined,
    )
    .map(([forgeId]) => ({ forgeId, source: forges.get(forgeId).webhooks }));
  if (sources.length === 0) return [];
  return [
    createEventArrivalTask({
      forges: sources,
      known: async (forgeId, guids) => {
        if (guids.length === 0) return new Set<string>();
        // Stored as the webhook names them: with the code host in front, unless it is the default one.
        const prefix = forgeId === forges.defaultForgeId ? "" : `${forgeId}:`;
        const { rows } = await db.query<{ delivery_guid: string }>(
          `SELECT delivery_guid FROM delivery WHERE forge_id = $1 AND delivery_guid = ANY($2::text[])`,
          [forgeId, guids.map((guid) => `${prefix}${guid}`)],
        );
        return new Set(rows.map(({ delivery_guid }) => delivery_guid.slice(prefix.length)));
      },
      store: new PgEventArrivalStore(db),
      log,
    }),
  ];
}

/**
 * The scheduled work a worker does by itself, with how often it is due. The
 * worker takes back stale jobs on its own, more often than this.
 */
export function dueTasksOf(
  config: HailConfig,
  base: TaskBase,
  file?: SettingsFile,
): ScheduledTask[] {
  return [
    ...siteChangeTasksOf(config, base, file).map((task) => ({
      task,
      everyMs: SITE_CHANGES_EVERY_MS,
    })),
    ...pollTasksOf(config, base),
    { task: unseenTaskOf(config, base), everyMs: HOUR_MS },
    ...reconcileTasksOf(config, base).map((task) => ({ task, everyMs: HOUR_MS })),
    ...holdReminderTasksOf(config, base).map((task) => ({ task, everyMs: HOUR_MS })),
    ...clearLookTasksOf(config, base).map((task) => ({ task, everyMs: CLEAR_LOOK_EVERY_MS })),
    ...buildLookTasksOf(config, base).map((task) => ({ task, everyMs: BUILD_LOOK_EVERY_MS })),
    ...leftBranchTasksOf(config, base).map((task) => ({ task, everyMs: HOUR_MS })),
    ...eventArrivalTasksOf(config, base).map((task) => ({ task, everyMs: EVENT_ARRIVAL_EVERY_MS })),
    ...issuePollTasksOf(config, base),
    { task: retentionTaskOf(config, base), everyMs: HOUR_MS },
  ];
}

/** The schedule this instance's workers and commands share. */
export function scheduleOf(config: HailConfig, db: Db): PgTickSchedule {
  return new PgTickSchedule(db, config.routing.instance_id ?? "");
}

/** True when every task did all of its work; a repository that could not be polled counts as a failure. */
export function allDone(report: TickReport): boolean {
  return report.ok && report.tasks.every((task) => (task.counts?.["failed"] ?? 0) === 0);
}

/** Runs tasks once in order, sends the metrics and closes the database. A stop request ends the run before the next task or repository. */
async function runTasks(
  command: "poll" | "tick",
  config: HailConfig,
  base: ProcessBase,
  runtime: HostRuntime,
  tasks: readonly TickTask[],
): Promise<TickReport> {
  const stop = new AbortController();
  const removeStop = runtime.onStop(() => {
    stop.abort();
  });
  const reporting = composeMetrics({
    ...{ config, command, staysUp: false, log: base.log },
    ...{ fetch: runtime.fetch, clock: runtime.clock, secrets: { read: base.readSecret } },
  });
  try {
    reporting.start(base.db);
    // So that no worker begins the same work again right after a timer did it.
    await scheduleOf(config, base.db).record(tasks.map(({ id }) => id));
    return await runTick(tasks, {
      capabilities: new Set(),
      clock: runtime.clock,
      log: base.log,
      signal: stop.signal,
    });
  } finally {
    removeStop();
    await reporting.close();
    await base.db.close().catch(() => undefined);
  }
}
