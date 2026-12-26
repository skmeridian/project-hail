import { lstat, readFile } from "node:fs/promises";

import { parseReport } from "./testReport.js";
import type { ReportedTest, ReportFormat } from "./testReport.js";

/** The largest report that is read. */
const MAX_REPORT_BYTES = 16 * 1024 * 1024;

/**
 * The tests of the report a command left at `file`, or null when there is no
 * whole report of that format.
 *
 * Invariant: the file was written by code of a pull request, so it is only
 * data. A link is not followed, nothing but a regular file is opened, its
 * size is limited, and nothing it names is loaded.
 *
 * @param file a path the host chose, in a directory whose processes have ended
 */
export async function readReport(
  format: ReportFormat,
  file: string,
): Promise<ReportedTest[] | null> {
  const found = await lstat(file).catch(() => null);
  if (found?.isFile() !== true || found.size > MAX_REPORT_BYTES) return null;
  return parseReport(format, await readFile(file, "utf8"));
}
