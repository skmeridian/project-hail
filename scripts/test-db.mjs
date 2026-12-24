// Runs the integration tests that need a real Postgres (`test/**/*.dbtest.ts`).
//
// - Skips cleanly (exit 0, with a message) when HAIL_TEST_DATABASE_URL is unset,
//   so `pnpm test:db` is safe to run anywhere.
// - Exits 0 with a message when there are no integration tests yet.
//
// Written without shell-isms so it behaves the same on Linux, macOS and Windows.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const SUFFIX = ".dbtest.ts";
const ROOT = "test";

if (!process.env["HAIL_TEST_DATABASE_URL"]) {
  console.log(
    "test:db skipped: HAIL_TEST_DATABASE_URL is not set. " +
      "Run `pnpm db:up` and see .env.example to enable the integration tests.",
  );
  process.exit(0);
}

const files = readdirSync(ROOT, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(SUFFIX))
  .map((entry) => join(entry.parentPath, entry.name))
  .sort();

if (files.length === 0) {
  console.log(`test:db: no files matching ${ROOT}/**/*${SUFFIX}; nothing to run.`);
  process.exit(0);
}

// Integration tests share one database, so run the files one at a time.
const result = spawnSync(
  process.execPath,
  ["--import", "tsx", "--test", "--test-concurrency=1", ...files],
  { stdio: "inherit" },
);

if (result.error) {
  console.error(`test:db: could not start the test runner: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
