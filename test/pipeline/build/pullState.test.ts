import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { pullRequestState } from "../../../src/pipeline/build/pullState.js";
import type { Read } from "../../../src/pipeline/build/facts.js";

const known = <T>(value: T): Read<T> => ({ ok: true, value });
const unread = (): Read<boolean> => ({ ok: false });

describe("pull request state for an issue build", () => {
  it("is ready only when a review is required", () => {
    assert.equal(pullRequestState(known(true)).state, "ready");
    assert.equal(pullRequestState(known(false)).state, "draft");
    assert.equal(pullRequestState(unread()).state, "draft");
  });
});
