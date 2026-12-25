// Writes or checks docs/status.md, the verification status page.
//
//   tsx scripts/status.ts            render docs/status.md from docs/status.data.json
//   tsx scripts/status.ts --check    fail when the data is invalid, a row links to a
//                                    missing file, or the page differs from the data
//
// This file is the IO shell; every rule is in scripts/status/render.ts. Paths
// are joined with node:path and line endings are normalised before comparing,
// so it behaves the same on Linux, macOS and Windows.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  STATUS_DATA_PATH,
  STATUS_PAGE_PATH,
  checkStatusData,
  parseStatusData,
  renderStatusPage,
} from "./status/render.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const at = (path: string): string => join(root, ...path.split("/"));

function fail(problems: readonly string[]): void {
  for (const problem of problems) console.error(problem);
  process.exitCode = 1;
}

const parsed = parseStatusData(JSON.parse(readFileSync(at(STATUS_DATA_PATH), "utf8")));
if (!parsed.ok) {
  fail(parsed.problems.map((problem) => `${STATUS_DATA_PATH}: ${problem}`));
} else {
  const problems = checkStatusData(parsed.data, (path) => existsSync(at(path)));
  const page = renderStatusPage(parsed.data);
  if (problems.length > 0) {
    fail(problems.map((problem) => `${STATUS_DATA_PATH}: ${problem}`));
  } else if (process.argv.includes("--check")) {
    const current = existsSync(at(STATUS_PAGE_PATH))
      ? readFileSync(at(STATUS_PAGE_PATH), "utf8").replace(/\r\n/gu, "\n")
      : "";
    if (current !== page) {
      fail([`${STATUS_PAGE_PATH} differs from ${STATUS_DATA_PATH}; run \`pnpm status:write\``]);
    }
  } else {
    writeFileSync(at(STATUS_PAGE_PATH), page);
  }
}
