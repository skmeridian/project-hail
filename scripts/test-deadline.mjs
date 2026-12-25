// Preloaded by `pnpm test` (`--import`). Ends a test file whose process would
// otherwise never exit, and says what kept it alive.
//
// `--test-timeout` fails a test that takes too long, but it does not end the
// process: a handle the test left open (a timer, a pipe, a child) keeps the
// file, and with it the whole run, waiting for ever. The same holds for a file
// whose tests all passed. This deadline turns both into one named failure.
// It cannot fire while a synchronous call blocks the process.
import { getActiveResourcesInfo } from "node:process";
import { setTimeout } from "node:timers";

const DEADLINE_MS = Number(process.env.HAIL_TEST_FILE_DEADLINE_MS ?? 180_000);

// Set by the test runner in the process of each test file, and not in the runner itself.
if (process.env.NODE_TEST_CONTEXT !== undefined) {
  const timer = setTimeout(() => {
    const file = process.argv[1] ?? "a test file";
    const open = getActiveResourcesInfo().join(", ") || "nothing";
    process.stderr.write(
      `${file} did not end within ${String(DEADLINE_MS / 1000)} s; still open: ${open}\n`,
    );
    process.exit(1);
  }, DEADLINE_MS);
  // A file that ends by itself is never held up.
  timer.unref();
}
