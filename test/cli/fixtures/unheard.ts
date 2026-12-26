// A command that logs until it is asked to stop, with the wiring of src/cli/main.ts and a real standard output.
import { appendFileSync } from "node:fs";

import { watchOutput } from "../../../src/cli/closedPipe.js";

const record = process.argv[2] ?? "";
const output = watchOutput(["worker"], process, () => () => undefined);
let asked = 0;
const timer = setInterval(() => {
  process.stdout.write("a line of the log\n");
  if (asked === 0) return;
  // Goes on writing for a while, as a worker does while it ends.
  asked += 1;
  if (asked < 10) return;
  clearInterval(timer);
  process.exitCode = output.logLost() ? 1 : 0;
}, 20);
output.onStop(() => {
  asked += 1;
  appendFileSync(record, "asked\n");
  process.stderr.write("stopping\n");
});
