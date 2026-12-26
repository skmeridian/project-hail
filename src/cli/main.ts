#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { hostname } from "node:os";

import { nodeConfigFiles } from "../config/nodeFiles.js";
import { connectDb } from "../core/db.js";
import { readMigrations } from "../core/migrate.js";
import { createNewFile } from "../util/newFile.js";
import { readFrom } from "../util/readFrom.js";
import { onOutputError } from "./closedPipe.js";
import { systemClock } from "./compose/runtime.js";
import { runCli } from "./run.js";

/** Reads the package version; works from both `src/cli` and `dist/cli`. */
function readVersion(): string {
  const raw: unknown = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  );
  if (typeof raw === "object" && raw !== null && "version" in raw) {
    const { version } = raw;
    if (typeof version === "string") return version;
  }
  return "unknown";
}

// The only place in the command line that touches `process`: everything below
// receives the environment, the file system and the output sinks as values.
const argv = process.argv.slice(2);
process.stdout.on("error", onOutputError(argv));
process.exitCode = await runCli(argv, {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
  files: nodeConfigFiles,
  createFile: createNewFile,
  readFrom,
  connectDb,
  readMigrations: () => readMigrations(),
  fetch: (url, init) => fetch(url, init),
  clock: systemClock,
  hostname: hostname(),
  pid: process.pid,
  platform: process.platform,
  onStop: (listener) => {
    // SIGINT and SIGTERM exist on every platform Node runs on; Windows delivers SIGINT for Ctrl+C.
    process.on("SIGINT", listener);
    process.on("SIGTERM", listener);
    return () => {
      process.off("SIGINT", listener);
      process.off("SIGTERM", listener);
    };
  },
  version: readVersion(),
});
