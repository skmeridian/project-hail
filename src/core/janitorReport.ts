/**
 * Renders a janitor report as text for `hail gc` and `hail gc --dry-run`.
 * Pure: the same report always renders the same lines.
 */
import { formatBytes } from "../util/diskSpace.js";
import type { JanitorItem, JanitorReport } from "./janitorRun.js";
import type { DiskVerdict } from "./janitorTypes.js";
import type { RetentionResult } from "./retention.js";

const VERB: Readonly<Record<JanitorItem["status"], string>> = {
  planned: "would remove",
  done: "removed",
  skipped: "skipped",
  failed: "FAILED",
};

function describe(item: JanitorItem): string {
  const { action } = item;
  const what =
    action.type === "remove-path"
      ? `untracked ${action.role} entry ${action.path}`
      : `${action.kind} ${action.locator}`;
  const verb = action.type === "forget" && item.status !== "skipped" ? "forgot" : VERB[item.status];
  const detail = item.detail === undefined ? "" : ` [${item.detail}]`;
  return `  ${verb}: ${what} (${action.reason}, ${formatBytes(item.bytes)})${detail}`;
}

function diskLine(label: string, verdict: DiskVerdict): string {
  const state = verdict.acceptAgentJobs
    ? "accepting agent jobs"
    : `REFUSING agent jobs (${verdict.reason ?? "unknown"})`;
  const free = verdict.freeBytes === null ? "unknown" : formatBytes(verdict.freeBytes);
  const used = verdict.usedBytes === null ? "unknown" : formatBytes(verdict.usedBytes);
  return `disk ${label}: ${state}; free ${free}, used by managed roots ${used}`;
}

/**
 * The human-readable report: one line per removal with its reason and byte
 * count, then warnings, totals, the disk verdict and, when given, the
 * database retention results.
 */
export function formatJanitorReport(
  report: JanitorReport,
  retention: readonly RetentionResult[] = [],
): string {
  const lines = [
    `hail gc${report.dryRun ? " (dry run: nothing was changed)" : ""} on ${report.host}`,
  ];
  if (report.items.length === 0) lines.push("  nothing to remove");
  for (const item of report.items) lines.push(describe(item));
  for (const warning of report.warnings)
    lines.push(`  warning (${warning.code}): ${warning.detail}`);
  for (const result of retention) {
    const verb = report.dryRun ? "would delete" : "deleted";
    if (result.status === "failed" || result.status === "skipped") {
      const why = result.status === "failed" ? "FAILED" : "skipped, the table does not exist";
      lines.push(`  database: ${result.table} ${why} (${result.code ?? "unknown"})`);
      continue;
    }
    const note = result.status === "done" ? "" : ` [${result.status}]`;
    lines.push(`  database: ${verb} ${String(result.rows)} rows from ${result.table}${note}`);
  }
  lines.push(
    `total: ${report.summary.replace(/[0-9]+ bytes/u, formatBytes(report.bytes))}`,
    diskLine("before", report.diskBefore),
  );
  if (report.diskAfter !== null) lines.push(diskLine("after", report.diskAfter));
  return lines.join("\n");
}
