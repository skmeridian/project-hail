import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { authorizeCommand } from "../../src/authz/command.js";
import type { CommandPolicy, CommandRequest } from "../../src/authz/command.js";
import { DEFAULT_PERMISSION_MATRIX } from "../../src/authz/matrix.js";
import { readRoleFacts } from "../../src/authz/roleReader.js";
import type { DenyReason } from "../../src/authz/types.js";
import { FakePermissionLookup } from "../fakes/permissionLookup.js";

import {
  LIVE_SOURCES,
  NO_FACTS,
  REPO,
  SOURCES,
  UNREADABLE,
  alice,
  bob,
  carol,
  hailBot,
  mallory,
  ok,
} from "./support.js";

const POLICY: CommandPolicy = {
  sources: SOURCES,
  matrix: DEFAULT_PERMISSION_MATRIX,
  edited: "ignore",
};
const TRUSTED_EDITOR: CommandPolicy = { ...POLICY, edited: "trusted-editor" };

const OPTED_IN_AT = "2026-03-01T10:00:00Z";
const AFTER = "2026-03-01T11:00:00Z";
const LATER = "2026-03-01T12:00:00Z";

/** A maintainer's unedited `bot:fix`, posted after the opt-in: the one request that is allowed. */
function request(change: Partial<CommandRequest> = {}): CommandRequest {
  return {
    action: "command.fix",
    tag: "bot:fix",
    comment: { author: alice, body: "bot:fix", createdAt: AFTER },
    authorFacts: NO_FACTS,
    lastEditor: ok(null),
    optIn: ok({ at: OPTED_IN_AT }),
    policy: POLICY,
    ...change,
  };
}

function reasonOf(change: Partial<CommandRequest>): DenyReason | "allowed" {
  const decision = authorizeCommand(request(change));
  return decision.allowed ? "allowed" : decision.reason;
}

describe("authorizeCommand", () => {
  it("allows a maintainer's fresh command", () => {
    assert.deepEqual(authorizeCommand(request()), {
      allowed: true,
      action: "command.fix",
      role: "maintainer",
    });
    assert.equal(
      reasonOf({ comment: { author: carol, body: "bot:fix", createdAt: AFTER } }),
      "allowed",
    );
  });

  it("denies an outsider and a contributor: their comment causes no work", () => {
    for (const author of [mallory, bob, { login: "" }]) {
      const decision = authorizeCommand(
        request({ comment: { author, body: "bot:fix", createdAt: AFTER } }),
      );
      assert.equal(decision.allowed, false, author.login);
      assert.equal(!decision.allowed && decision.reason, "role-too-low");
    }
  });

  it("ignores text that is not the command", () => {
    const bodies = [
      "please run bot:fix",
      "> bot:fix",
      "alice wrote:\r\n> bot:fix\r\n",
      "```\nbot:fix\n```",
      "bot:fixer",
      "bot:review",
      "",
    ];
    for (const body of bodies) {
      assert.equal(
        reasonOf({ comment: { author: alice, body, createdAt: AFTER } }),
        "not-a-command",
        JSON.stringify(body),
      );
    }
    assert.equal(
      reasonOf({ comment: { author: alice, body: "thanks\r\nbot:fix\r\n", createdAt: AFTER } }),
      "allowed",
    );
    assert.equal(
      reasonOf({ comment: { author: alice, body: "bot:fix", createdAt: AFTER, minimized: true } }),
      "not-a-command",
    );
  });

  it("ignores a command written by a bot, Hail itself or a listed identity", () => {
    const sources = {
      ...SOURCES,
      users: { ...SOURCES.users, maintainer: ["alice", "hail-bot[bot]", "hail-operator", "dana"] },
    };
    const policy = { ...POLICY, sources };
    for (const author of [hailBot, { login: "hail-operator" }, { login: "dana", isBot: true }]) {
      assert.equal(
        reasonOf({ policy, comment: { author, body: "bot:fix", createdAt: AFTER } }),
        "bot-actor",
        author.login,
      );
    }
  });

  it("ignores an edited command by default, whoever edited it", () => {
    const edited = { author: alice, body: "bot:fix", createdAt: AFTER, updatedAt: LATER };
    assert.equal(reasonOf({ comment: edited }), "edited");
    assert.equal(
      reasonOf({ comment: edited, lastEditor: ok({ actor: alice, facts: NO_FACTS }) }),
      "edited",
    );
    // A maintainer's command later edited by a non-maintainer.
    assert.equal(
      reasonOf({ comment: edited, lastEditor: ok({ actor: mallory, facts: NO_FACTS }) }),
      "edited",
    );
    // The forge names another editor even though the timestamps do not show an edit.
    assert.equal(reasonOf({ lastEditor: ok({ actor: mallory, facts: NO_FACTS }) }), "edited");
    // An update stamp equal to the creation stamp is not an edit.
    assert.equal(
      reasonOf({ comment: { author: alice, body: "bot:fix", createdAt: AFTER, updatedAt: AFTER } }),
      "allowed",
    );
  });

  it("under trusted-editor, requires the last editor to hold the role too", () => {
    const edited = { author: alice, body: "bot:fix", createdAt: AFTER, updatedAt: LATER };
    const by = (actor: { login: string; isBot?: boolean }): DenyReason | "allowed" =>
      reasonOf({
        policy: TRUSTED_EDITOR,
        comment: edited,
        lastEditor: ok({ actor, facts: NO_FACTS }),
      });
    assert.equal(by(alice), "allowed");
    assert.equal(by({ login: "ALICE" }), "allowed");
    assert.equal(by(carol), "allowed");
    assert.equal(by(mallory), "editor-not-authorized");
    assert.equal(by(bob), "editor-not-authorized");
    assert.equal(by(hailBot), "editor-not-authorized");
    assert.equal(
      reasonOf({ policy: TRUSTED_EDITOR, comment: edited, lastEditor: UNREADABLE }),
      "editor-unreadable",
    );
    assert.equal(
      reasonOf({ policy: TRUSTED_EDITOR, comment: edited, lastEditor: ok(null) }),
      "editor-unreadable",
    );
    // An outsider's comment edited into a command by a maintainer is still the outsider's.
    assert.equal(
      reasonOf({
        policy: TRUSTED_EDITOR,
        comment: { ...edited, author: mallory },
        lastEditor: ok({ actor: alice, facts: NO_FACTS }),
      }),
      "role-too-low",
    );
    // The editor's role rests on a source that could not be read.
    assert.equal(
      reasonOf({
        policy: { ...TRUSTED_EDITOR, sources: LIVE_SOURCES },
        comment: edited,
        lastEditor: ok({ actor: mallory, facts: { forgePermission: UNREADABLE, teams: [] } }),
      }),
      "editor-unreadable",
    );
  });

  it("requires the command to come after the current opt-in", () => {
    assert.equal(reasonOf({ optIn: ok(null) }), "not-opted-in");
    assert.equal(reasonOf({ optIn: UNREADABLE }), "opt-in-unreadable");
    assert.equal(reasonOf({ optIn: ok({ at: LATER }) }), "before-opt-in");
    assert.equal(reasonOf({ optIn: ok({ at: AFTER }) }), "before-opt-in");
    assert.equal(reasonOf({ optIn: ok({ at: "yesterday" }) }), "bad-timestamp");
    assert.equal(
      reasonOf({ comment: { author: alice, body: "bot:fix", createdAt: "soon" } }),
      "bad-timestamp",
    );
    assert.equal(
      reasonOf({
        comment: { author: alice, body: "bot:fix", createdAt: AFTER, updatedAt: "later" },
      }),
      "bad-timestamp",
    );
  });

  it("lets the command that starts consent come before any opt-in, but only from a maintainer", () => {
    const on = (author: { login: string }): DenyReason | "allowed" =>
      reasonOf({
        action: "consent.on",
        tag: "bot:on",
        optIn: ok(null),
        comment: { author, body: "bot:on", createdAt: AFTER },
      });
    assert.equal(on(alice), "allowed");
    assert.equal(on(bob), "role-too-low");
    assert.equal(on(mallory), "role-too-low");
    assert.equal(
      reasonOf({
        action: "consent.off",
        tag: "bot:off",
        optIn: ok(null),
        comment: { author: alice, body: "bot:off", createdAt: AFTER },
      }),
      "not-opted-in",
    );
  });

  it("says role-unreadable when the author's role rests on a source that could not be read", () => {
    const policy = { ...POLICY, sources: LIVE_SOURCES };
    const comment = { author: mallory, body: "bot:fix", createdAt: AFTER };
    assert.equal(
      reasonOf({ policy, comment, authorFacts: { forgePermission: UNREADABLE, teams: [] } }),
      "role-unreadable",
    );
    assert.equal(
      reasonOf({ policy, comment, authorFacts: { forgePermission: ok("admin"), teams: [] } }),
      "allowed",
    );
  });

  it("denies when the role was revoked between the comment and the act", async () => {
    const lookup = new FakePermissionLookup();
    lookup.setPermission("mallory", "admin");
    const policy = { ...POLICY, sources: LIVE_SOURCES };
    const comment = { author: mallory, body: "bot:fix", createdAt: AFTER };
    const subject = { actor: mallory, repo: REPO };

    const atCommentTime = await readRoleFacts(lookup, LIVE_SOURCES, subject);
    assert.equal(reasonOf({ policy, comment, authorFacts: atCommentTime }), "allowed");

    lookup.setPermission("mallory", "read");
    const atActTime = await readRoleFacts(lookup, LIVE_SOURCES, subject);
    assert.equal(reasonOf({ policy, comment, authorFacts: atActTime }), "role-too-low");
  });

  it("applies the matrix per action", () => {
    const cases: [CommandRequest["action"], string, { login: string }, DenyReason | "allowed"][] = [
      ["command.review", "bot:review", alice, "allowed"],
      ["command.review", "bot:review", bob, "role-too-low"],
      ["retry", "bot:retry", alice, "allowed"],
      ["resume-breaker", "bot:resume", alice, "role-too-low"],
      ["resume-breaker", "bot:resume", carol, "allowed"],
    ];
    for (const [action, tag, author, expected] of cases) {
      assert.equal(
        reasonOf({ action, tag, comment: { author, body: tag, createdAt: AFTER } }),
        expected,
        `${author.login} ${action}`,
      );
    }
  });
});
