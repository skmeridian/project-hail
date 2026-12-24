import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isSelfCaused, selfEventPreflight } from "../../src/core/selfEvents.js";
import { claimedJob } from "./support.js";

const self = ["hail-bot[bot]"];

describe("isSelfCaused", () => {
  it("recognises the bot's own comment, label and push events, ignoring case", () => {
    for (const kind of ["comment", "pr.labeled", "push", "pr.synchronize"] as const) {
      assert.equal(isSelfCaused({ kind, payload: { author: "Hail-Bot[bot]" } }, self), true);
    }
  });

  it("lets events by anyone else, and events with no author, through", () => {
    assert.equal(isSelfCaused({ kind: "comment", payload: { author: "alice" } }, self), false);
    assert.equal(isSelfCaused({ kind: "comment", payload: {} }, self), false);
    assert.equal(isSelfCaused({ kind: "comment", payload: { author: "" } }, [""]), false);
  });

  it("never applies to the host's own run jobs or to kinds left off the list", () => {
    const payload = { author: "hail-bot[bot]" };
    assert.equal(isSelfCaused({ kind: "run.fixer", payload }, self), false);
    assert.equal(isSelfCaused({ kind: "pr.closed", payload }, self), false);
    assert.equal(isSelfCaused({ kind: "pr.closed", payload }, self, ["pr.closed"]), true);
  });
});

describe("selfEventPreflight", () => {
  it("returns an ignored outcome for a self-caused event and null otherwise", () => {
    const preflight = selfEventPreflight(() => self);
    const mine = claimedJob("1", "comment");
    const own = { ...mine, job: { ...mine.job, payload: { author: "hail-bot[bot]" } } };
    assert.deepEqual(preflight(own), {
      kind: "ignored",
      summary: "the event was caused by the bot's own write",
      reason: "self-event",
    });
    assert.equal(preflight(mine), null);
  });
});
