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

describe("isSelfCaused: account ids and login spellings", () => {
  const bot = { logins: ["hail-bot[bot]"], accountIds: ["4100"] };

  it("matches the bot's login with or without the [bot] suffix, on either side", () => {
    // Polling and webhooks can report the same app account under both spellings.
    assert.equal(isSelfCaused({ kind: "comment", payload: { author: "hail-bot" } }, self), true);
    assert.equal(isSelfCaused({ kind: "comment", payload: { author: "HAIL-BOT" } }, self), true);
    const bare = ["hail-bot"];
    assert.equal(
      isSelfCaused({ kind: "comment", payload: { author: "hail-bot[bot]" } }, bare),
      true,
    );
    // Only the suffix is folded: another account is still another account.
    assert.equal(isSelfCaused({ kind: "comment", payload: { author: "hail-bot2" } }, self), false);
    assert.equal(isSelfCaused({ kind: "comment", payload: { author: "[bot]" } }, self), false);
    assert.equal(isSelfCaused({ kind: "comment", payload: { author: "x" } }, ["[bot]", ""]), false);
  });

  it("lets the account id decide when both sides have one", () => {
    const byId = { author: "renamed-bot", authorId: "4100" };
    assert.equal(isSelfCaused({ kind: "comment", payload: byId }, bot), true);
    // Someone who took the bot's old login is not the bot.
    const impostor = { author: "hail-bot[bot]", authorId: "9999" };
    assert.equal(isSelfCaused({ kind: "comment", payload: impostor }, bot), false);
  });

  it("falls back to the login when either side has no id", () => {
    const noId = { author: "hail-bot" };
    assert.equal(isSelfCaused({ kind: "comment", payload: noId }, bot), true);
    const withId = { author: "hail-bot", authorId: "4100" };
    assert.equal(
      isSelfCaused({ kind: "comment", payload: withId }, { logins: ["hail-bot"] }),
      true,
    );
    const empty = { logins: ["hail-bot"], accountIds: [""] };
    assert.equal(
      isSelfCaused({ kind: "comment", payload: { author: "x", authorId: "" } }, empty),
      false,
    );
    assert.equal(isSelfCaused({ kind: "comment", payload: { authorId: 4100 } }, bot), false);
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
