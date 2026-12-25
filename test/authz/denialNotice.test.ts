import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { decideDenialNotice, denialNoticeKey } from "../../src/authz/denialNotice.js";
import type { DenialNoticeInput } from "../../src/authz/denialNotice.js";
import type { DenyReason } from "../../src/authz/types.js";

import { UNREADABLE, ok } from "./support.js";

function input(change: Partial<DenialNoticeInput> = {}): DenialNoticeInput {
  return {
    reason: "role-too-low",
    mode: "once",
    actorIsBot: false,
    optedIn: ok(true),
    alreadyNoticed: ok(false),
    ...change,
  };
}

describe("decideDenialNotice", () => {
  it("posts the first notice for an actor on an opted-in pull request", () => {
    assert.deepEqual(decideDenialNotice(input()), { post: true, why: "post" });
  });

  it("stays silent in every other case", () => {
    const cases: [Partial<DenialNoticeInput>, string][] = [
      [{ alreadyNoticed: ok(true) }, "already-noticed"],
      [{ alreadyNoticed: UNREADABLE }, "already-noticed"],
      [{ mode: "silent" }, "silent-mode"],
      [{ mode: "loud" as DenialNoticeInput["mode"] }, "silent-mode"],
      [{ actorIsBot: true }, "bot"],
      [{ optedIn: ok(false) }, "no-consent"],
      [{ optedIn: UNREADABLE }, "no-consent"],
      [{ reason: "not-a-command" }, "no-notice-reason"],
      [{ reason: "bot-actor" }, "no-notice-reason"],
      [{ reason: "not-opted-in" }, "no-notice-reason"],
      [{ reason: "opt-in-unreadable" }, "no-notice-reason"],
    ];
    for (const [change, why] of cases) {
      assert.deepEqual(decideDenialNotice(input(change)), { post: false, why }, why);
    }
  });

  it("notices each reason a person can act on", () => {
    const reasons: DenyReason[] = [
      "role-too-low",
      "role-unreadable",
      "edited",
      "editor-unreadable",
      "editor-not-authorized",
      "before-opt-in",
      "bad-timestamp",
      "fork-policy",
      "rate-limited",
      "rate-unreadable",
    ];
    for (const reason of reasons) {
      assert.equal(decideDenialNotice(input({ reason })).post, true, reason);
    }
  });
});

describe("denialNoticeKey", () => {
  it("keys on the account id, so a rename does not earn a second notice", () => {
    assert.equal(
      denialNoticeKey({ id: "u-666", login: "mallory" }),
      denialNoticeKey({ id: "u-666", login: "mallory-renamed" }),
    );
    assert.notEqual(
      denialNoticeKey({ id: "u-666", login: "mallory" }),
      denialNoticeKey({ id: "u-667", login: "mallory" }),
    );
    assert.equal(denialNoticeKey({ id: "", login: "mallory" }), null);
  });
});
