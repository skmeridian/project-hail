import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MAX_CHECKS_NAMED, evictionText } from "../../../src/pipeline/handlers/queueEviction.js";
import type { FailedInQueue } from "../../../src/pipeline/handlers/queueEviction.js";

const unit: FailedInQueue = {
  name: "unit",
  line: { test: "adds the total", error: "AssertionError: 3 !== 4" },
};

describe("evictionText", () => {
  it("names the failing check, its test and its error, and does not blame this pull request", () => {
    const text = evictionText({ reason: "checks-failed", failed: [unit] });
    assert.match(text, /`unit` \(`adds the total`: `AssertionError: 3 !== 4`\)/u);
    assert.match(text, /may be in one of them/u);
  });

  it("says what could not be read", () => {
    assert.match(
      evictionText({ reason: "unknown", failed: null }),
      /Why, and which checks failed, could not be read/u,
    );
    assert.match(
      evictionText({ reason: "checks-failed", failed: null }),
      /because checks failed\. Which checks failed could not be read/u,
    );
    assert.match(
      evictionText({ reason: "checks-timed-out", failed: [] }),
      /did not finish in time\. No check is reported as failed/u,
    );
  });

  it("states a cause only when the code host named one", () => {
    assert.doesNotMatch(evictionText({ reason: "unknown", failed: [unit] }), /because/u);
    assert.match(evictionText({ reason: "conflict", failed: null }), /merge conflict/u);
    assert.match(evictionText({ reason: "manual", failed: null }), /somebody took it out/u);
  });

  it("keeps hostile and long text inside its code span, and the whole short", () => {
    const long = "`x` **now**\n".repeat(400);
    const check: FailedInQueue = { name: long, line: { test: long, error: long } };
    const text = evictionText({ reason: "checks-failed", failed: Array(9).fill(check) });
    // Three names, and what the first of them printed.
    assert.equal(text.split("`").length - 1, (MAX_CHECKS_NAMED + 2) * 2);
    assert.ok(!text.includes("\n"));
    assert.match(text, /and 6 more/u);
    assert.ok(text.length < 800);
  });
});
