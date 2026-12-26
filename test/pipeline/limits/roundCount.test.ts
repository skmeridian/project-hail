import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { roundCount } from "../../../src/pipeline/limits/loopFacts.js";

describe("roundCount", () => {
  it("keeps every head in the life of the pull request, whoever pushed the new one", () => {
    assert.deepEqual(roundCount({ aaa: 2 }, "aaa"), { atHead: 2, forPr: 2 });
    // A second head starts its own count. The first head's rounds stay in forPr.
    assert.deepEqual(roundCount({ aaa: 2 }, "bbb"), { atHead: 0, forPr: 2 });
    assert.deepEqual(roundCount({ aaa: 2, bbb: 1 }, "bbb"), { atHead: 1, forPr: 3 });
  });
});
