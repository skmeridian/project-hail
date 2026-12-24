import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { FailureClass, NormalisedCheck } from "../../../src/pipeline/checks/index.js";
import { classifyFailure } from "../../../src/pipeline/checks/index.js";
import { CONFIG } from "./fixtures.js";

const config = { ...CONFIG, flaky: ["e2e *", "smoke"] };

describe("classifyFailure", () => {
  const cases: readonly (readonly [
    title: string,
    check: NormalisedCheck,
    log: string | null,
    cls: FailureClass,
    rule: string,
  ])[] = [
    ["a plain failure is real", { name: "build", state: "failure" }, null, "real", "default"],
    [
      "a plain failure with an ordinary log is real",
      { name: "build", state: "failure" },
      "expected 1, got 2",
      "real",
      "default",
    ],
    ["cancelled", { name: "build", state: "cancelled" }, null, "cancelled", "state-cancelled"],
    ["timed out", { name: "build", state: "timed-out" }, null, "timed-out", "state-timed-out"],
    [
      "an infrastructure marker in the log",
      { name: "build", state: "failure" },
      "write failed: No Space Left On Device\r\n",
      "infrastructure",
      "log-marker",
    ],
    [
      "a flaky-listed check by glob",
      { name: "e2e chrome", state: "failure" },
      null,
      "flaky",
      "flaky-list",
    ],
    [
      "a flaky-listed check by name",
      { name: "smoke", state: "failure" },
      "expected 1, got 2",
      "flaky",
      "flaky-list",
    ],
    [
      "infrastructure is decided before flaky",
      { name: "smoke", state: "failure" },
      "runner lost contact",
      "infrastructure",
      "log-marker",
    ],
    [
      "action required needs a person",
      { name: "build", state: "failure", detail: "action-required" },
      "runner lost",
      "needs-human",
      "action-required",
    ],
    [
      "an unknown conclusion needs a person",
      { name: "smoke", state: "failure", detail: "unknown-conclusion" },
      null,
      "needs-human",
      "unknown-conclusion",
    ],
    [
      "a skipped check that does not count needs a person",
      { name: "build", state: "skipped" },
      null,
      "needs-human",
      "skipped-not-accepted",
    ],
    [
      "a neutral check that does not count needs a person",
      { name: "build", state: "neutral" },
      null,
      "needs-human",
      "neutral-not-accepted",
    ],
  ];
  for (const [title, check, log, cls, rule] of cases) {
    it(title, () => {
      assert.deepEqual(classifyFailure(check, log, config), { class: cls, rule });
    });
  }

  it("an empty marker never matches", () => {
    const result = classifyFailure({ name: "build", state: "failure" }, "anything", {
      flaky: [],
      infrastructureMarkers: [""],
    });
    assert.equal(result.class, "real");
  });
});
