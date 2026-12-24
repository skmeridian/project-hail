#!/usr/bin/env node
import { readFileSync } from "node:fs";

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

process.exitCode = runCli(process.argv.slice(2), readVersion(), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
});
