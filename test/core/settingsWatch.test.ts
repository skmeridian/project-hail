import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { settingsAreDue } from "../../src/core/settingsWatch.js";

const never = { firstAt: null, lastAt: null, endsAt: null };

describe("when a running process takes up other settings", () => {
  it("goes on while nothing changed", () => {
    assert.equal(settingsAreDue(never, 1e12), false);
  });

  it("waits until nothing changed for a minute", () => {
    const seen = { ...never, firstAt: 0, lastAt: 40_000 };
    assert.equal(settingsAreDue(seen, 99_999), false);
    assert.equal(settingsAreDue(seen, 100_000), true);
  });

  it("waits five minutes at most when changes keep coming", () => {
    const seen = { ...never, firstAt: 0, lastAt: 299_000 };
    assert.equal(settingsAreDue(seen, 299_999), false);
    assert.equal(settingsAreDue(seen, 300_000), true);
  });

  it("does not wait when a change ends by itself", () => {
    assert.equal(settingsAreDue({ ...never, endsAt: 100 }, 99), false);
    assert.equal(settingsAreDue({ ...never, endsAt: 100 }, 100), true);
  });
});
