import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { failedOutsideCode as decide, failedToLoad } from "../../../src/pipeline/checks/noise.js";

/** For a job the CI system does not call broken off. */
const failedOutsideCode = (log: string | null): boolean => decide(log, null);

const FAILED = "##[error]Process completed with exit code 1.";
const CANCELED = "##[error]The operation was canceled.";

/** The part of a job log that one `run` step writes. */
function step(command: string, ...output: string[]): string {
  const [title = ""] = command.split("\n");
  const opening = [`##[group]Run ${title}`, command, "shell: /usr/bin/bash -e {0}", "##[endgroup]"];
  return [...opening, ...output].join("\n");
}

/** The part of a job log that a step with an action writes. */
function action(name: string, ...output: string[]): string {
  return [`##[group]Run ${name}`, "with:", "  clean: true", "##[endgroup]", ...output].join("\n");
}

function job(...parts: string[]): string {
  return ["Current runner version: '2.0.0'", ...parts, "Post job cleanup."].join("\n");
}

describe("failedOutsideCode", () => {
  it("knows a network error in a step that only prepares the job", () => {
    for (const text of [
      job(step("npm ci", "npm error code ECONNRESET", FAILED)),
      job(step("pnpm install --frozen-lockfile", "error: 503 Service Unavailable", FAILED)),
      job(action("actions/checkout@v4", "Could not resolve host: git.example", FAILED)),
      job(action("actions/setup-node@v4", "connect ETIMEDOUT", CANCELED)),
      job("Getting action download info", "##[error]502 Bad Gateway"),
      job(step("npm ci", "npm error code ECONNRESET", FAILED)).replaceAll("\n", "\r\n"),
    ]) {
      assert.equal(failedOutsideCode(text), true, text);
    }
  });

  it("takes a network error anywhere else for real, also when no failed test can be read", () => {
    for (const text of [
      job(step("make verify", "Error: read ECONNRESET", FAILED)),
      job(step("npm ci && npm test", "Error: read ECONNRESET", FAILED)),
      job(step("npm ci\nnpm test", "Error: read ECONNRESET", FAILED)),
      job(action("octo-org/run-tests@v1", "503 Service Unavailable", FAILED)),
      // Retried and overcome in the setup; what failed is the step behind it.
      job(step("npm ci", "npm warn retry ECONNRESET"), step("make verify", "bad", FAILED)),
      job(step("npm ci", "ECONNRESET", FAILED), step("make verify", "ECONNRESET", FAILED)),
      // The start of the log is missing, so nobody knows which step this is.
      `Error: read ECONNRESET\n${FAILED}`,
      "npm error code ECONNRESET",
    ]) {
      assert.equal(failedOutsideCode(text), false, text);
    }
  });

  it("takes a job that ran out of time for real, because a test may hang", () => {
    const late = "##[error]The job has exceeded the maximum execution time of 10m0s";
    assert.equal(failedOutsideCode(job(step("make verify", "waiting", late, CANCELED))), false);
    assert.equal(failedOutsideCode(job(step("npm ci", "resolving", late, CANCELED))), false);
    assert.equal(failedOutsideCode(null), false);
  });

  const STOPPED = "##[error]The runner has received a shutdown signal. This can happen.";

  it("knows a lost runner by a step that never ended, with or without a log", () => {
    assert.equal(decide(null, "unfinished"), true);
    assert.equal(decide(job(step("make verify", "waiting")), "unfinished"), true);
    assert.equal(decide(null, "cancelled"), false);
  });

  it("knows a runner that was shut down by its cancelled step and its own line together", () => {
    const log = job(step("make verify", "waiting", STOPPED, CANCELED));
    assert.equal(decide(log, "cancelled"), true);
    assert.equal(decide(job(step("make verify", "waiting", CANCELED)), "cancelled"), false);
  });

  it("never takes the word of a log for a lost runner, because a test can print it", () => {
    for (const said of [
      STOPPED,
      "##[error]The hosted runner lost communication with the server.",
      "##[error]No space left on device",
    ]) {
      assert.equal(decide(job(step("make verify", said, FAILED)), null), false, said);
    }
  });

  it("takes everything it does not know for real", () => {
    for (const text of ["", "error TS2304: Cannot find name 'x'.", "exit code 1", "timeout"]) {
      assert.equal(failedOutsideCode(job(step("npm ci", text, FAILED))), false, text);
    }
  });

  it("lets a failed test or a suite that did not load outweigh the evidence", () => {
    for (const text of [
      "✖ reconnects (9ms)\nError: read ECONNRESET",
      "Test suite failed to run\nECONNRESET",
      "Cannot find module './cart.js'\nconnection reset by peer",
    ]) {
      assert.equal(failedOutsideCode(job(step("npm ci", text, FAILED))), false, text);
      assert.equal(decide(job(step("make verify", text)), "unfinished"), false, text);
      assert.equal(decide(job(step("make verify", text, STOPPED)), "cancelled"), false, text);
    }
  });
});

describe("failedToLoad", () => {
  it("is about tests that never ran, not about tests that failed", () => {
    assert.equal(failedToLoad("collected 0 items\n== no tests ran in 0.01s ==\n"), true);
    assert.equal(failedToLoad("ERROR collecting tests/test_cart.py"), true);
    assert.equal(failedToLoad("✖ adds the total (2ms)\nAssertionError: 3 !== 4\n"), false);
  });
});
