import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

import { jobDirsUnder } from "../../runners/process/envPolicy.js";
import { parseReport } from "./testReport.js";
import type { ReportFormat, TestReport } from "./testReport.js";

/** The largest report that is read. */
const MAX_REPORT_BYTES = 16 * 1024 * 1024;

/**
 * A new path for the report of one run. It is in the run's folder for
 * temporary files, the one place beside the checkout that a command may write
 * in when it runs as another user.
 */
export function reportPathIn(scratchDir: string): string {
  return path.join(jobDirsUnder(scratchDir).tmp, `report-${randomUUID()}`);
}

/**
 * What the report says that a command left at `file`, or null when there is no
 * whole report of that format.
 *
 * Invariant: the file was written by code of a pull request, so it is only
 * data. A link is not followed, nothing but a regular file is opened, its
 * size is limited, and nothing it names is loaded.
 *
 * @param file a path the host chose, in a directory whose processes have ended
 */
export async function readReport(format: ReportFormat, file: string): Promise<TestReport | null> {
  const found = await lstat(file).catch(() => null);
  if (found?.isFile() !== true || found.size > MAX_REPORT_BYTES) return null;
  return parseReport(format, await readFile(file, "utf8"));
}
