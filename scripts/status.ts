// Checks the facts under docs/status/ and writes docs/status.md, the
// verification status page, from them.
//
//   tsx scripts/status.ts            check the facts, then write the page
//   tsx scripts/status.ts --check    check the facts only: fail when one is invalid
//                                    or a row links to a missing file. A page that is
//                                    older than the facts is said and is no failure.
//
// This file is the IO shell; the rules are in scripts/status/. Paths are
// joined with node:path and line endings are normalised before comparing, so
// it behaves the same on Linux, macOS and Windows.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readFacts } from "./status/facts.js";
import {
  STATUS_FACTS_PATH,
  STATUS_PAGE_PATH,
  checkStatusData,
  generatedOn,
  renderStatusPage,
} from "./status/render.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const at = (path: string): string => join(root, ...path.split("/"));
const today = new Date().toISOString().slice(0, 10);

const parsed = readFacts(root);
const problems = parsed.ok
  ? checkStatusData(parsed.data, (path) => existsSync(at(path)), today)
  : parsed.problems;
if (!parsed.ok || problems.length > 0) {
  for (const problem of problems) console.error(`${STATUS_FACTS_PATH}/${problem}`);
  process.exitCode = 1;
} else if (process.argv.includes("--check")) {
  const page = existsSync(at(STATUS_PAGE_PATH))
    ? readFileSync(at(STATUS_PAGE_PATH), "utf8").replace(/\r\n/gu, "\n")
    : "";
  if (page !== renderStatusPage(parsed.data, generatedOn(page) ?? today)) {
    console.log(
      `The facts are valid. ${STATUS_PAGE_PATH} is older than they are, which is fine in an ` +
        "ordinary change; `pnpm status:write` refreshes it.",
    );
  }
} else {
  writeFileSync(at(STATUS_PAGE_PATH), renderStatusPage(parsed.data, today));
}
