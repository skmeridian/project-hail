import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { known, unread } from "../../../src/forge/types.js";
import { shouldReadOpenPulls } from "../../../src/pipeline/handlers/buildFacts.js";

describe("cheap issue look reads", () => {
  it("does not list pull requests for an untracked issue without the build label", () => {
    assert.equal(
      shouldReadOpenPulls({ state: "open", labels: known(["bug"]), label: "build", hasRow: false }),
      false,
    );
    assert.equal(
      shouldReadOpenPulls({ state: "open", labels: known(["bug"]), label: "build", hasRow: true }),
      true,
    );
    assert.equal(
      shouldReadOpenPulls({ state: "open", labels: unread(), label: "build", hasRow: false }),
      true,
    );
  });
});
