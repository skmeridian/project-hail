import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { failedOutsideCode, failedToLoad } from "../../../src/pipeline/checks/noise.js";

const FAILED = { timedOut: false };
const LATE = { timedOut: true };

describe("failedOutsideCode", () => {
  it("knows a failure of the network and a lost runner", () => {
    for (const text of [
      "npm error code ECONNRESET",
      "curl: (6) Could not resolve host: registry.example",
      "error: 503 Service Unavailable",
      "The runner has received a shutdown signal.",
      "The hosted runner: r-1 lost communication with the server.",
      "write failed: No space left on device",
    ]) {
      assert.equal(failedOutsideCode(FAILED, text), true, text);
    }
  });

  it("takes everything it does not know for real", () => {
    for (const text of ["", "error TS2304: Cannot find name 'x'.", "exit code 1", "timeout"]) {
      assert.equal(failedOutsideCode(FAILED, text), false, text);
    }
    assert.equal(failedOutsideCode(FAILED, null), false);
  });

  it("lets a failed test or a suite that did not load outweigh the evidence", () => {
    for (const text of [
      "✖ reconnects (9ms)\nError: read ECONNRESET\n",
      "Test suite failed to run\nECONNRESET\n",
      "Cannot find module './cart.js'\nconnection reset by peer\n",
    ]) {
      assert.equal(failedOutsideCode(FAILED, text), false, text);
      assert.equal(failedOutsideCode(LATE, text), false, text);
    }
  });

  it("counts a check that ran out of time, with or without an output", () => {
    assert.equal(failedOutsideCode(LATE, null), true);
    assert.equal(failedOutsideCode(LATE, "still installing\n"), true);
  });
});

describe("failedToLoad", () => {
  it("is about tests that never ran, not about tests that failed", () => {
    assert.equal(failedToLoad("collected 0 items\n== no tests ran in 0.01s ==\n"), true);
    assert.equal(failedToLoad("ERROR collecting tests/test_cart.py"), true);
    assert.equal(failedToLoad("✖ adds the total (2ms)\nAssertionError: 3 !== 4\n"), false);
  });
});
