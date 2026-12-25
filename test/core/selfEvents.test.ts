import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { eventAuthorship, isSelfCaused, selfEventPreflight } from "../../src/core/selfEvents.js";
import { claimedJob } from "./support.js";

const self = { accountIds: ["4100"] };
const own = { author: "hail-bot[bot]", authorId: "4100" };

describe("isSelfCaused", () => {
  it("recognises the bot's own comment, label and push events by account id", () => {
    for (const kind of ["comment", "pr.labeled", "push", "pr.synchronize"] as const) {
      assert.equal(isSelfCaused({ kind, payload: own }, self), true);
    }
    // The login plays no part: a renamed bot is still the bot.
    const renamed = { author: "renamed-bot", authorId: "4100" };
    assert.equal(isSelfCaused({ kind: "comment", payload: renamed }, self), true);
    assert.equal(isSelfCaused({ kind: "comment", payload: { authorId: "4100" } }, self), true);
  });

  it("never recognises the bot by login", () => {
    // Someone who took the bot's login is not the bot.
    const impostor = { author: "hail-bot[bot]", authorId: "9999" };
    assert.equal(isSelfCaused({ kind: "comment", payload: impostor }, self), false);
    for (const author of ["hail-bot[bot]", "hail-bot", "HAIL-BOT"]) {
      assert.equal(isSelfCaused({ kind: "comment", payload: { author } }, self), false, author);
    }
  });

  it("lets events by anyone else, and events with no author, through", () => {
    const alice = { author: "alice", authorId: "101" };
    assert.equal(eventAuthorship({ kind: "comment", payload: alice }, self), "other");
    assert.equal(eventAuthorship({ kind: "pr.labeled", payload: {} }, self), "other");
    assert.equal(eventAuthorship({ kind: "comment", payload: { authorId: 4100 } }, self), "other");
  });

  it("never applies to the host's own run jobs or to kinds left off the list", () => {
    assert.equal(eventAuthorship({ kind: "run.fixer", payload: own }, self), "not-applicable");
    assert.equal(isSelfCaused({ kind: "pr.closed", payload: own }, self), false);
    assert.equal(isSelfCaused({ kind: "pr.closed", payload: own }, self, ["pr.closed"]), true);
  });

  it("cannot judge an event that names a login without an account id", () => {
    const payload = { author: "hail-bot[bot]" };
    assert.equal(eventAuthorship({ kind: "comment", payload }, self), "unidentified");
    const blank = { author: "alice", authorId: "" };
    assert.equal(eventAuthorship({ kind: "comment", payload: blank }, self), "unidentified");
  });

  it("cannot judge anything without the bot's account id", () => {
    for (const accountIds of [[], [""]]) {
      assert.equal(
        eventAuthorship({ kind: "comment", payload: own }, { accountIds }),
        "identity-missing",
      );
      assert.equal(isSelfCaused({ kind: "comment", payload: own }, { accountIds }), false);
    }
    // A blank id on both sides is not a match.
    const blank = { author: "x", authorId: "" };
    assert.equal(isSelfCaused({ kind: "comment", payload: blank }, { accountIds: [""] }), false);
  });
});

describe("selfEventPreflight", () => {
  const withPayload = (payload: Record<string, string>): ReturnType<typeof claimedJob> => {
    const base = claimedJob("1", "comment");
    return { ...base, job: { ...base.job, payload } };
  };

  it("returns an ignored outcome for a self-caused event and null otherwise", () => {
    const preflight = selfEventPreflight(() => self);
    assert.deepEqual(preflight(withPayload(own)), {
      kind: "ignored",
      summary: "the event was caused by the bot's own write",
      reason: "self-event",
    });
    assert.equal(preflight(withPayload({ author: "alice", authorId: "101" })), null);
    assert.equal(preflight(claimedJob("1", "comment")), null);
    assert.equal(preflight(claimedJob("2", "run.fixer")), null);
  });

  it("starts no work for an account it cannot identify", () => {
    const preflight = selfEventPreflight(() => self);
    const outcome = preflight(withPayload({ author: "hail-bot[bot]" }));
    assert.equal(outcome?.kind, "ignored");
    assert.equal(outcome?.reason, "author-unidentified");
  });

  it("fails loudly when the bot's account id is not configured", () => {
    const preflight = selfEventPreflight(() => ({ accountIds: [] }));
    const outcome = preflight(withPayload({ author: "alice", authorId: "101" }));
    assert.equal(outcome?.kind, "failed");
    assert.equal(outcome?.reason, "self-identity-missing");
    // Jobs that are not events the bot could cause are not affected.
    assert.equal(preflight(claimedJob("2", "run.fixer")), null);
  });
});
