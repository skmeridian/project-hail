#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { nodeConfigFiles } from "../config/nodeFiles.js";
import { connectDb } from "../core/db.js";
import { readMigrations } from "../core/migrate.js";
import { createNewFile } from "../util/newFile.js";
import { readFrom } from "../util/readFrom.js";
import { NodeExec } from "../workspace/exec.js";
import { versionOf } from "./buildVersion.js";
import { watchOutput } from "./closedPipe.js";
import { EXIT_FAILURE } from "./commands.js";
import { gitCloneProbe } from "./compose/cloneProbe.js";
import { systemClock } from "./compose/runtime.js";
import { nodeTooOld } from "./nodeVersion.js";
import { runCli } from "./run.js";

/** The package's own manifest; found from both `src/cli` and `dist/cli`. */
function readManifest(): { readonly version: string; readonly node: unknown } {
  const raw: unknown = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  );
  if (typeof raw !== "object" || raw === null) return { version: "unknown", node: undefined };
  const version = "version" in raw && typeof raw.version === "string" ? raw.version : "unknown";
  const engines = "engines" in raw ? raw.engines : undefined;
  const node =
    typeof engines === "object" && engines !== null && "node" in engines ? engines.node : undefined;
  return { version, node };
}

const manifest = readManifest();
const tooOld = nodeTooOld(process.versions.node, manifest.node);
if (tooOld !== null) {
  process.stderr.write(`hail: ${tooOld}\n`);
  process.exit(1);
}

// The only place in the command line that touches `process`: everything below
// receives the environment, the file system and the output sinks as values.
const argv = process.argv.slice(2);
const output = watchOutput(argv, process, (listener) => {
  // Without the wrapper the listener would get the name of the signal.
  const asked = (): void => {
    listener();
  };
  // SIGINT and SIGTERM exist on every platform Node runs on; Windows delivers SIGINT for Ctrl+C.
  process.on("SIGINT", asked);
  process.on("SIGTERM", asked);
  return () => {
    process.off("SIGINT", asked);
    process.off("SIGTERM", asked);
  };
});
const code = await runCli(argv, {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
  files: nodeConfigFiles,
  createFile: createNewFile,
  readFrom,
  connectDb,
  readMigrations: () => readMigrations(),
  fetch: (url, init) => fetch(url, init),
  probeClone: gitCloneProbe({ exec: new NodeExec(), hostEnv: process.env, cwd: tmpdir() }),
  clock: systemClock,
  startedAt: new Date(performance.timeOrigin),
  hostname: hostname(),
  pid: process.pid,
  platform: process.platform,
  arch: process.arch,
  node: process.versions.node,
  onStop: output.onStop,
  logOutput: output,
  version: versionOf({
    moduleFile: fileURLToPath(import.meta.url),
    pkg: manifest.version,
    readBuilt: () => readFileSync(new URL("./commit.txt", import.meta.url), "utf8"),
    readSource: () =>
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        timeout: 5000,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      }),
  }),
});
process.exitCode = output.logLost() ? EXIT_FAILURE : code;
