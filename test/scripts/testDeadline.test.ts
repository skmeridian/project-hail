import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));

/** Runs a snippet as the test runner would run a test file, with the deadline preloaded. */
function run(code: string, deadlineMs: number) {
  return spawnSync(process.execPath, ["--import", "./scripts/test-deadline.mjs", "-e", code], {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: "child",
      HAIL_TEST_FILE_DEADLINE_MS: String(deadlineMs),
    },
  });
}

describe("the deadline of a test file", () => {
  it("ends a process that an open handle keeps alive, and names what is open", () => {
    const result = run("setInterval(() => {}, 1000)", 200);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /did not end within 0\.2 s; still open: .*Timeout/u);
  });

  it("does not hold up a process that ends by itself", () => {
    const result = run("0", 50_000);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });
});
