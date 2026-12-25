import path from "node:path";

import type { HailConfig } from "../../config/types.js";
import type { Db, SqlParam } from "../../core/db.js";
import { readInstallationId } from "../../core/installation.js";
import { formatJanitorReport, reportTitle, retentionLines } from "../../core/janitorReport.js";
import { runJanitor } from "../../core/janitorRun.js";
import type { JanitorReport } from "../../core/janitorRun.js";
import { RootConfigError, ensureManagedRoot, rootState } from "../../core/janitorScan.js";
import type { ManagedRoot, RootState } from "../../core/janitorScan.js";
import { PgLeaseReader } from "../../core/leasesPg.js";
import { PgResourceStore } from "../../core/resourcesPg.js";
import type { Queryable } from "../../core/resourcesPg.js";
import { retentionRules, runRetention } from "../../core/retention.js";
import type { RetentionResult } from "../../core/retention.js";
import type { Logger } from "../../core/types.js";
import { resolveWorkRoot } from "../../workspace/paths.js";
import type { WorkRootLayout } from "../../workspace/paths.js";
import { composeStore } from "./base.js";
import { toJanitorPolicy, toRetentionDays } from "./host.js";
import { ComposeError } from "./runtime.js";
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
    { role: "cache", path: layout.cache },
    { role: "deps", path: layout.deps },
  ];
}

/** What one cleaning pass found. */
export interface CleanupReport {
  readonly host: string;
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
    throw new ComposeError(both);
  }
}

const REFUSED_ROOT: Partial<Record<RootState, string>> = {
  foreign:
    "belongs to another Hail installation; give each installation its own workspace.root and " +
    "workspace.host_root",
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
    const refused = REFUSED_ROOT[await rootState(root.path, installation)];
    if (refused !== undefined) throw new ComposeError(`the directory ${root.path} ${refused}`);
  }
  for (const root of roots) {
    const state = await ensureManagedRoot(root, installation).catch((error: unknown) => {
      throw error instanceof RootConfigError ? new ComposeError(error.message) : error;
    });
    if (state !== "ours") log.event("cleanup.root-unmanaged", { path: root.path });
  }
}

/**
 * `hail gc --dry-run`: what a cleaning pass on this host would remove, and why.
 *
 * Invariants:
 * - It changes nothing: no file, no row, not even this host's heartbeat.
 * - It calls no code host and reads none of their credentials.
 * - A run whose host has gone still counts as alive, because only a real pass
 *   may end it; what that run owns is therefore not in the report.
 *
 * @throws {ComposeError} when the process cannot be composed or a root is unusable.
 */
export async function previewCleanup(
  config: HailConfig,
  runtime: HostRuntime,
  options: { readonly schema?: string } = {},
): Promise<CleanupReport> {
  const roots = await rootsOf(config);
  const { db, log } = await composeStore(config, runtime, options);
  const now = (): Date => runtime.clock.now();
  const host = runtime.hostname;
  // The stores only pass text, numbers, dates and null, which is what the driver accepts.
  const rows: Queryable = {
    query: (text, values = []) => db.query(text, values as readonly SqlParam[]),
  };
  try {
    const janitor =
      roots === null
        ? null
        : await runJanitor(
            {
              ...{ host, roots, log, now, installation: await readInstallationId(db) },
              store: new PgResourceStore(rows, now),
              leases: new PgLeaseReader(rows),
              runs: { markLost: () => Promise.reject(new Error("a dry run ends no agent run")) },
              policy: toJanitorPolicy(config),
            },
            { dryRun: true },
          );
    const retention = await runRetention(rows, retentionRules(toRetentionDays(config)), {
      ...{ now, log },
      dryRun: true,
    });
    return { host, janitor, retention };
  } catch (error) {
    if (error instanceof RootConfigError) throw new ComposeError(error.message);
    throw error;
  } finally {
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
export function formatCleanup({ host, janitor, retention }: CleanupReport): string {
  if (janitor !== null) return `${formatJanitorReport(janitor, retention)}\n`;
  const lines = [
    reportTitle(host, true),
    "  no directory was looked at: workspace.root and workspace.host_root are not set",
    ...retentionLines(retention, true),
  ];
  return `${lines.join("\n")}\n`;
}
