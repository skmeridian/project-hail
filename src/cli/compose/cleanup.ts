import path from "node:path";

import type { HailConfig } from "../../config/types.js";
import { createTryAdvisoryLock } from "../../core/advisoryLock.js";
import { PgAgentRunStore } from "../../core/agentRunsPg.js";
import type { Db, SqlParam } from "../../core/db.js";
import { createDiskGate, fullerDisk } from "../../core/diskGate.js";
import { readInstallationId } from "../../core/installation.js";
import { formatJanitorReport, reportTitle, retentionLines } from "../../core/janitorReport.js";
import { checkDiskForAgentJobs, runJanitor } from "../../core/janitorRun.js";
import type { JanitorReport } from "../../core/janitorRun.js";
import { RootConfigError, ensureManagedRoot, rootState } from "../../core/janitorScan.js";
import type { ManagedRoot, RootState } from "../../core/janitorScan.js";
import { PgLeaseReader } from "../../core/leasesPg.js";
import { endOrphanProcesses } from "../../core/orphanProcesses.js";
import { ownershipWriteFence } from "../../core/ownershipFence.js";
import { processRemover, starterLives } from "../../core/processRemover.js";
import type { ProcessControl } from "../../core/processRemover.js";
import { PgResourceStore } from "../../core/resourcesPg.js";
import type { Queryable } from "../../core/resourcesPg.js";
import { retentionRules, runRetention } from "../../core/retention.js";
import type { RetentionResult } from "../../core/retention.js";
import type { ScheduledTask } from "../../core/tickSchedule.js";
import type { Clock, JobKind, Logger } from "../../core/types.js";
import { createProcessControl } from "../../runners/process/processControl.js";
import { callRunAs } from "../../runners/process/runAsCall.js";
import { createTreeKiller } from "../../runners/process/tree.js";
import type { DiskSpace } from "../../util/diskSpace.js";
import { resolveWorkRoot } from "../../workspace/paths.js";
import type { WorkRootLayout } from "../../workspace/paths.js";
import { composeStore } from "./base.js";
import { toJanitorPolicy, toRetentionDays } from "./host.js";
import { ComposeError } from "./runtime.js";
import { rootProblems } from "./startChecks.js";
import type { HostRuntime } from "./runtime.js";

/**
 * The directories cleaning may look at: the ones Hail makes inside the two
 * configured roots, each a root of its own. Anything else an operator keeps
 * directly in a configured root is never even listed.
 */
export function cleanupRoots(layout: WorkRootLayout): ManagedRoot[] {
  return [
    { role: "work", path: layout.jobs },
    { role: "work", path: layout.threads },
    { role: "work", path: layout.hostJobs },
    { role: "work", path: layout.hostThreads },
    { role: "work", path: layout.hostRuns },
    { role: "transcripts", path: layout.transcripts },
    { role: "cache", path: layout.cache },
    { role: "deps", path: layout.deps },
  ];
}

/** What one cleaning pass found. */
export interface CleanupReport {
  readonly host: string;
  readonly dryRun: boolean;
  /** Null when this host has no workspace roots: then only the database was looked at. */
  readonly janitor: JanitorReport | null;
  readonly retention: readonly RetentionResult[];
}

/** The directories to look at; null when neither root is configured. */
async function rootsOf(config: HailConfig): Promise<ManagedRoot[] | null> {
  const { root, host_root: hostRoot } = config.workspace;
  if (root === undefined && hostRoot === undefined) return null;
  const both = "workspace.root and workspace.host_root must be two existing, separate directories";
  if (root === undefined || hostRoot === undefined) throw new ComposeError(both);
  try {
    return cleanupRoots(await resolveWorkRoot(path.resolve(root), path.resolve(hostRoot)));
  } catch {
    const problems = await rootProblems(config);
    throw new ComposeError(problems.length === 0 ? both : problems.join("; "));
  }
}

/** A directory the worker's user may not read or write is a set-up problem, so it is named. */
function asSetupProblem(directory: string, error: unknown): unknown {
  if (error instanceof RootConfigError) return new ComposeError(error.message);
  const code: unknown = error instanceof Error && "code" in error ? error.code : undefined;
  if (code !== "EACCES" && code !== "EPERM" && code !== "EROFS") return error;
  return new ComposeError(
    `the directory ${directory} cannot be used (${code}): the user this process runs as must ` +
      "be able to write workspace.root and workspace.host_root",
  );
}

const REFUSED_ROOT: Partial<Record<RootState, string>> = {
  foreign:
    "belongs to another Hail installation, which is one with another database; give each " +
    "installation its own workspace.root and workspace.host_root. If your database is new and no " +
    "other installation uses these directories, stop the workers, empty both and start again " +
    '(docs/cleanup.md, "A new database with old directories")',
  linked:
    "is a link; make it a directory, or point workspace.root or workspace.host_root at the other disk",
};

/**
 * Makes the directories Hail cleans and writes this installation's marker
 * into each new or empty one. A worker does this before it creates anything
 * in them.
 *
 * A directory that holds things and has no marker is used all the same, and
 * said so in the log: only what the ledger names is ever removed from it.
 *
 * @throws {ComposeError} when a directory belongs to another installation or
 *   is itself a link: the two would overwrite each other, or nothing could
 *   ever be cleaned.
 */
export async function claimRoots(config: HailConfig, db: Db, log: Logger): Promise<void> {
  const roots = await rootsOf(config);
  if (roots === null) return;
  const installation = await readInstallationId(db);
  // Look at every directory before the first marker is written, so that a
  // refusal leaves nothing behind in what belongs to somebody else.
  for (const root of roots) {
    const state = await rootState(root.path, installation).catch((error: unknown) => {
      throw asSetupProblem(root.path, error);
    });
    const refused = REFUSED_ROOT[state];
    if (refused !== undefined) throw new ComposeError(`the directory ${root.path} ${refused}`);
  }
  for (const root of roots) {
    const state = await ensureManagedRoot(root, installation).catch((error: unknown) => {
      throw asSetupProblem(root.path, error);
    });
    if (state !== "ours") log.event("cleanup.root-unmanaged", { path: root.path });
  }
}

/**
 * What a worker asks before every claim: the kinds it must leave in the queue
 * because this host's disk is too full for a checkout (`workspace.max_disk`,
 * `workspace.min_free_disk`). Undefined when it has no roots.
 *
 * Free space is read now, on both roots. The smaller one counts, and when one
 * cannot be read the answer is no. The use of the disk is what the last
 * cleaning pass measured.
 */
export function diskGateOf(input: {
  readonly config: HailConfig;
  readonly db: Db;
  readonly log: Logger;
  readonly clock: Clock;
  readonly host: string;
  /** Replaces the reading of one disk. Tests only. */
  readonly readDisk?: (target: string) => Promise<DiskSpace | null>;
}): (() => Promise<readonly JobKind[]>) | undefined {
  const { config, db, log, clock, host } = input;
  const { root, host_root: hostRoot } = config.workspace;
  if (root === undefined || hostRoot === undefined) return undefined;
  const store = new PgResourceStore(rowsOf(db), () => clock.now());
  const readDisk = () => fullerDisk([root, hostRoot], input.readDisk);
  const policy = toJanitorPolicy(config);
  return createDiskGate(
    () => checkDiskForAgentJobs({ store, host, log, policy, readDisk, diskPath: root }),
    clock,
  );
}

/** How a cleaning pass is asked to run. */
export interface CleanupOptions {
  readonly schema?: string;
  /** Report what would be removed; change nothing. */
  readonly dryRun: boolean;
}

/** What a cleaning pass stands on. */
interface CleanupInput {
  readonly config: HailConfig;
  readonly db: Db;
  readonly log: Logger;
  readonly clock: Clock;
  readonly host: string;
  readonly dryRun: boolean;
  /** Aborting ends the pass between two removals; the next pass goes on. */
  readonly signal: AbortSignal;
}

// The stores only pass text, numbers, dates and null, which is what the driver accepts.
/**
 * The janitor's view of processes. With `workspace.run_as` the recorded pid
 * is sudo, which this user often cannot signal, and another user's marker is
 * not readable here. The launcher, as that user, ends only the named marker.
 */
function processControlFor(config: HailConfig): ProcessControl {
  const user = config.workspace.run_as?.user;
  return createProcessControl({
    killer: createTreeKiller(),
    ...(user === undefined
      ? {}
      : {
          runAs: {
            call: async (op, marker, directories, workerCgroup) => {
              const result = await callRunAs({
                user,
                frame: {
                  op,
                  marker,
                  workerCgroup: workerCgroup ?? null,
                  ...(directories === undefined ? {} : { directories }),
                },
              });
              return { code: result.code, stdout: result.stdout };
            },
          },
        }),
  });
}

const rowsOf = (db: Db): Queryable => ({
  query: (text, values = []) => db.query(text, values as readonly SqlParam[]),
});

/**
 * One pass of the janitor over the directories of this host.
 *
 * Invariants:
 * - It takes no ownership lease and decides nothing about a pull request.
 *   Several may run at once, on one host or on many: each removal is taken by
 *   compare-and-set, and each delete re-checks what it is about to delete.
 * - A dry run changes nothing: no file, no row, not even this host's
 *   heartbeat. A run whose host has gone still counts as alive in it, because
 *   only a real pass may end one; what that run and its job own is therefore
 *   not in a dry run's report.
 *
 * @returns null when this host has no workspace roots.
 * @throws {ComposeError} when a root is unusable.
 */
async function cleanHost(input: CleanupInput): Promise<JanitorReport | null> {
  const { config, db, log, clock, host, dryRun, signal } = input;
  const now = (): Date => clock.now();
  const rows = rowsOf(db);
  const roots = await rootsOf(config);
  const { root, host_root: hostRoot } = config.workspace;
  if (roots === null || root === undefined || hostRoot === undefined) return null;
  const control = processControlFor(config);
  try {
    return await runJanitor(
      {
        ...{ host, roots, log, now, installation: await readInstallationId(db) },
        store: new PgResourceStore(rows, now),
        leases: new PgLeaseReader(rows),
        runs: runsOf(db),
        policy: toJanitorPolicy(config),
        readHostDisk: () => fullerDisk([root, hostRoot]),
        removers: { process: processRemover(control) },
        ...(config.workspace.run_as === undefined
          ? {}
          : {
              openPath: async (directory: string) => {
                const result = await callRunAs({
                  user: config.workspace.run_as?.user ?? "",
                  frame: { op: "open", directories: [directory] },
                  timeoutMs: 180_000,
                });
                if (result.code !== 0)
                  throw new Error("the agent-owned workspace could not be opened for cleanup");
              },
            }),
        starterLives: (row) => starterLives(control, row),
        // The lock workers hold while they use the object cache (`MirrorCache`): same key, the path.
        lockStore: createTryAdvisoryLock(db),
      },
      { dryRun, signal },
    );
  } catch (error) {
    if (error instanceof RootConfigError) throw new ComposeError(error.message);
    throw error;
  }
}

// Runs are only ended and looked up with it, which is not fenced; starting a run from here is refused.
const runsOf = (db: Db): PgAgentRunStore =>
  new PgAgentRunStore(db, { fence: ownershipWriteFence(() => null), isShadow: () => true });

/** How often a host looks for processes that a dead worker left. A worker asks once a minute what is due. */
const ORPHANS_EVERY_MS = 60_000;

/**
 * Ending the agents a dead worker left on this host ({@link endOrphanProcesses}),
 * as scheduled work of its workers. It is apart from the cleaning of the disk,
 * because an agent that nobody waits for costs money every minute.
 */
export function endOrphansTask(input: {
  readonly config: HailConfig;
  readonly db: Db;
  readonly host: string;
}): ScheduledTask {
  const { config, db, host } = input;
  const { runLostAfterMs, ownerGoneGraceMs: graceMs } = toJanitorPolicy(config);
  return {
    everyMs: ORPHANS_EVERY_MS,
    task: {
      id: "host.orphans",
      needs: ["workspace"],
      async run({ clock, log }) {
        const now = (): Date => clock.now();
        const rows = rowsOf(db);
        const { ended, failed } = await endOrphanProcesses({
          ...{ host, now, log, runLostAfterMs, graceMs, runs: runsOf(db) },
          store: new PgResourceStore(rows, now),
          leases: new PgLeaseReader(rows),
          control: processControlFor(config),
        });
        const summary = `${String(ended)} left-over processes ended, ${String(failed)} failed`;
        return { summary, counts: { ended, failed } };
      },
    },
  };
}

/** How often a host is cleaned while workers run on it. */
/** How often a worker with a workspace cleans the host. A janitor older than three of these is late. */
export const CLEAN_EVERY_MS = 15 * 60_000;

/**
 * The cleaning of one host's disk as scheduled work of its workers. It is due
 * for each host apart, because no other host can do it.
 */
export function cleanHostTask(input: Pick<CleanupInput, "config" | "db" | "host">): ScheduledTask {
  return {
    everyMs: CLEAN_EVERY_MS,
    task: {
      id: "host.clean",
      needs: ["workspace"],
      async run(context) {
        const report = await cleanHost({ ...input, ...context, dryRun: false });
        if (report === null) return { summary: "this host has no workspace roots" };
        return { summary: report.summary, counts: report.counts };
      },
    },
  };
}

/** One cleaning pass over this host's directories ({@link cleanHost}) and the database. */
export async function cleanUp(input: CleanupInput): Promise<CleanupReport> {
  const { config, db, log, clock, host, dryRun, signal } = input;
  const janitor = await cleanHost(input);
  const retention = await runRetention(rowsOf(db), retentionRules(toRetentionDays(config)), {
    ...{ now: () => clock.now(), log, dryRun, signal },
    batchSize: config.cleanup.batch_size,
  });
  return { host, dryRun, janitor, retention };
}

/**
 * `hail gc`: one cleaning pass, then everything is closed. A stop request
 * ends it between two removals. It calls no code host and reads none of
 * their credentials.
 *
 * @throws {ComposeError} when the process cannot be composed or a root is unusable.
 */
export async function runCleanup(
  config: HailConfig,
  runtime: HostRuntime,
  { dryRun, ...options }: CleanupOptions,
): Promise<CleanupReport> {
  await rootsOf(config); // refuse before anything is connected
  const { db, log } = await composeStore(config, runtime, options);
  const stop = new AbortController();
  const removeStop = runtime.onStop(() => {
    stop.abort();
  });
  try {
    const { clock, hostname: host } = runtime;
    return await cleanUp({ config, db, log, clock, host, dryRun, signal: stop.signal });
  } finally {
    removeStop();
    await db.close().catch(() => undefined);
  }
}

/** Warnings that mean a part was not looked at, so the report is not the whole truth. */
const UNSEEN: ReadonlySet<string> = new Set([
  "owners-unreadable",
  "root-unreadable",
  "root-foreign",
]);

/** True when everything could be read (and, in a real pass, removed). */
export function isComplete({ janitor, retention }: CleanupReport): boolean {
  return (
    !retention.some((result) => result.status === "failed") &&
    !(janitor?.warnings.some((warning) => UNSEEN.has(warning.code)) ?? false) &&
    !(janitor?.items.some((item) => item.status === "failed") ?? false)
  );
}

/** The report as text, ending in a line break. */
export function formatCleanup({ host, dryRun, janitor, retention }: CleanupReport): string {
  if (janitor !== null) return `${formatJanitorReport(janitor, retention)}\n`;
  const lines = [
    reportTitle(host, dryRun),
    "  no directory was looked at: workspace.root and workspace.host_root are not set",
    ...retentionLines(retention, dryRun),
  ];
  return `${lines.join("\n")}\n`;
}
