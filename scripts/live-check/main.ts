// Checks the GitHub adapter against a real test repository. It is a tool for
// developers: not part of `hail`, not run in CI, not in the package or the image.
//
//   pnpm exec tsx scripts/live-check/main.ts <owner>/<name>-testbed [--write | --clean]
//
// This file is the thin shell; the rules are in safety.ts and fetchGate.ts.
import { mkdtemp, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { systemClock } from "../../src/cli/compose/runtime.js";
import { nodeConfigFiles } from "../../src/config/nodeFiles.js";
import { NodeExec } from "../../src/workspace/exec.js";
import { removeTree } from "../../src/workspace/remove.js";
import { runLiveCheck } from "./run.js";

process.exitCode = await runLiveCheck({
  argv: process.argv.slice(2),
  env: process.env,
  files: nodeConfigFiles,
  sharedFile: async (file) => {
    const uid = process.getuid?.();
    if (uid === undefined) return null;
    const info = await stat(file);
    return info.uid !== uid || (info.mode & 0o077) !== 0;
  },
  fetch: (url, init) => fetch(url, init),
  clock: systemClock,
  exec: new NodeExec(),
  makeFolder: async () => {
    const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), "hail-live-check-")));
    return { path: folder, remove: () => removeTree(path.dirname(folder), folder) };
  },
  write: (line) => {
    console.log(line);
  },
  onStop: (stop) => {
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  },
});
