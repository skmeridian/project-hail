// Checks the GitHub adapter against a real test repository. It is a tool for
// developers: not part of `hail`, not run in CI, not in the package or the image.
//
//   pnpm exec tsx scripts/live-check/main.ts <owner>/<name>-testbed [--write | --clean]
//
// This file is the thin shell; the rules are in safety.ts and fetchGate.ts.
import { stat } from "node:fs/promises";

import { systemClock } from "../../src/cli/compose/runtime.js";
import { nodeConfigFiles } from "../../src/config/nodeFiles.js";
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
  write: (line) => {
    console.log(line);
  },
  onStop: (stop) => {
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  },
});
