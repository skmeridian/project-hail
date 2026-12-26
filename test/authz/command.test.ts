import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { authorizeCommand } from "../../src/authz/command.js";
import type { CommandComment, CommandPolicy, CommandRequest } from "../../src/authz/command.js";
import { DEFAULT_PERMISSION_MATRIX } from "../../src/authz/matrix.js";
import { readRoleFacts } from "../../src/authz/roleReader.js";
import { editStateOf } from "../../src/authz/types.js";
import type { Account, DenyReason, EditState } from "../../src/authz/types.js";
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
  hailOperator,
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

const NEVER: EditState = { kind: "never-edited" };
const UNKNOWN: EditState = { kind: "unknown" };
const editedBy = (editor: Account): EditState => ({ kind: "edited", editor });

function note(author: Account, body = "bot:fix", edit: EditState = NEVER): CommandComment {
  return { id: "c-1", author, body, createdAt: AFTER, edit };
}

/** A maintainer's unedited `bot:fix`, posted after the opt-in: the one request that is allowed. */
function request(change: Partial<CommandRequest> = {}): CommandRequest {
  return {
    action: "command.fix",
    tag: "bot:fix",
    comment: note(alice),
    authorFacts: NO_FACTS,
    editorFacts: null,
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
    assert.equal(reasonOf({ comment: note(carol, "bot:fix") }), "allowed");
  });

  it("denies an outsider and a contributor: their comment causes no work", () => {
    for (const author of [
      mallory,
      bob,
      { id: "", login: "alice" },
      { id: "u-777", login: "alice" },
    ]) {
      const decision = authorizeCommand(request({ comment: note(author) }));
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
      assert.equal(reasonOf({ comment: note(alice, body) }), "not-a-command", JSON.stringify(body));
    }
    assert.equal(reasonOf({ comment: note(alice, "thanks\r\nbot:fix\r\n") }), "allowed");
    assert.equal(reasonOf({ comment: { ...note(alice), minimized: true } }), "not-a-command");
  });

  it("ignores a command written by a bot, Hail itself or a listed identity", () => {
    const sources = {
      ...SOURCES,
      users: { ...SOURCES.users, maintainer: [alice.id, hailBot.id, hailOperator.id, "u-104"] },
    };
    const policy = { ...POLICY, sources };
    for (const author of [hailBot, hailOperator, { id: "u-104", login: "dana", isBot: true }]) {
      assert.equal(reasonOf({ policy, comment: note(author) }), "bot-actor", author.login);
    }
  });

  it("ignores an edited command by default, whoever edited it", () => {
    assert.equal(reasonOf({ comment: note(alice, "bot:fix", editedBy(alice)) }), "edited");
    // A maintainer's command later edited by a non-maintainer.
    assert.equal(reasonOf({ comment: note(alice, "bot:fix", editedBy(mallory)) }), "edited");
  });

  it("refuses a comment whose edit history is unknown, under every policy", () => {
    for (const policy of [POLICY, TRUSTED_EDITOR]) {
      assert.equal(
        reasonOf({ policy, comment: note(alice, "bot:fix", UNKNOWN) }),
        "editor-unreadable",
      );
      // A state this code does not know is not "never edited" either.
      assert.equal(
        reasonOf({ policy, comment: note(alice, "bot:fix", { kind: "maybe" } as never) }),
        "editor-unreadable",
      );
    }
  });

  it("derives the edit state fail closed", () => {
    const editor = { id: "u-101", login: "alice" };
    const table: [Parameters<typeof editStateOf>[0], EditState["kind"]][] = [
      [{ createdAt: AFTER, updatedAt: AFTER, lastEditor: null }, "never-edited"],
      [{ createdAt: AFTER, updatedAt: AFTER }, "never-edited"],
      [{ createdAt: AFTER, updatedAt: "2026-03-01T11:00:00.000Z" }, "never-edited"],
      // No update time: the forge did not say, so it may have been edited.
      [{ createdAt: AFTER }, "unknown"],
      [{ createdAt: AFTER, lastEditor: null }, "unknown"],
      // Edited, and the editor is missing or null: edited by an unknown party.
      [{ createdAt: AFTER, updatedAt: LATER }, "unknown"],
      [{ createdAt: AFTER, updatedAt: LATER, lastEditor: null }, "unknown"],
      // An editor without an account id cannot be identified.
      [{ createdAt: AFTER, updatedAt: LATER, lastEditor: { login: "alice" } }, "unknown"],
      [{ createdAt: AFTER, updatedAt: LATER, lastEditor: { login: "alice", id: "" } }, "unknown"],
      [{ createdAt: AFTER, updatedAt: "later" }, "unknown"],
      [{ createdAt: "soon", updatedAt: "soon" }, "unknown"],
      [{ createdAt: AFTER, updatedAt: LATER, lastEditor: editor }, "edited"],
      // A named editor wins over timestamps that show no edit.
      [{ createdAt: AFTER, updatedAt: AFTER, lastEditor: editor }, "edited"],
    ];
    for (const [comment, kind] of table) {
      assert.equal(editStateOf(comment).kind, kind, JSON.stringify(comment));
    }
    assert.deepEqual(
      editStateOf({ createdAt: AFTER, lastEditor: { id: "u-9", login: "x", isBot: true } }),
      { kind: "edited", editor: { id: "u-9", login: "x", isBot: true } },
    );
    // End to end: a comment the forge gave no update time for is not a command.
    const state = editStateOf({ createdAt: AFTER });
    assert.equal(reasonOf({ comment: note(alice, "bot:fix", state) }), "editor-unreadable");
  });

  it("under trusted-editor, requires the last editor to hold the role too", () => {
    const by = (editor: Account, editorFacts = NO_FACTS): DenyReason | "allowed" =>
      reasonOf({
        policy: TRUSTED_EDITOR,
        comment: note(alice, "bot:fix", editedBy(editor)),
        editorFacts,
      });
    assert.equal(by(alice), "allowed");
    assert.equal(by({ id: alice.id, login: "alice-renamed" }), "allowed");
    assert.equal(by(carol), "allowed");
    assert.equal(by(mallory), "editor-not-authorized");
    assert.equal(by(bob), "editor-not-authorized");
    assert.equal(by(hailBot), "editor-not-authorized");
    // Same login as the author, different account: not the author.
    assert.equal(by({ id: "u-777", login: "alice" }), "editor-not-authorized");
    assert.equal(by({ id: "", login: "alice" }), "editor-not-authorized");
    // Another account edited it and that account's facts were not read.
    assert.equal(
      reasonOf({
        policy: TRUSTED_EDITOR,
        comment: note(alice, "bot:fix", editedBy(carol)),
        editorFacts: null,
      }),
      "editor-unreadable",
    );
    // A self-edit needs no second read.
    assert.equal(
      reasonOf({
        policy: TRUSTED_EDITOR,
        comment: note(alice, "bot:fix", editedBy(alice)),
        editorFacts: null,
      }),
      "allowed",
    );
    // An outsider's comment edited into a command by a maintainer is still the outsider's.
    assert.equal(
      reasonOf({
        policy: TRUSTED_EDITOR,
        comment: note(mallory, "bot:fix", editedBy(alice)),
        editorFacts: NO_FACTS,
      }),
      "role-too-low",
    );
    // The editor's role rests on a source that could not be read.
    assert.equal(
      reasonOf({
        policy: { ...TRUSTED_EDITOR, sources: LIVE_SOURCES },
        comment: note(alice, "bot:fix", editedBy(mallory)),
        editorFacts: { forgePermission: UNREADABLE, teams: [] },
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
    assert.equal(reasonOf({ comment: { ...note(alice), createdAt: "soon" } }), "bad-timestamp");
  });

  it("counts what only stops, whenever it was written and whoever changed or hid it", () => {
    for (const [action, tag] of [
      ["hold", "bot:hold"],
      ["consent.off", "bot:off"],
    ] as const) {
      const given = (optIn: CommandRequest["optIn"], author = alice): DenyReason | "allowed" =>
        reasonOf({ action, tag, comment: note(author, tag), optIn });
      for (const optIn of [ok(null), UNREADABLE, ok({ at: LATER }), ok({ at: AFTER })]) {
        assert.equal(given(optIn), "allowed", `${action} ${JSON.stringify(optIn)}`);
        assert.equal(given(optIn, mallory), "role-too-low");
      }
      const edits: EditState[] = [UNKNOWN, editedBy(mallory)];
      for (const edit of edits) {
        const comment = { ...note(alice, tag, edit), minimized: true };
        assert.equal(reasonOf({ action, tag, comment }), "allowed");
        assert.equal(
          reasonOf({ action, tag, comment: { ...comment, author: hailBot } }),
          "bot-actor",
        );
      }
    }
    for (const action of ["unhold", "retry", "extend", "approve-merge", "command.fix"] as const) {
      assert.equal(reasonOf({ action, optIn: ok({ at: AFTER }) }), "before-opt-in", action);
    }
  });

  it("lets the command that starts consent come before any opt-in, but only from a maintainer", () => {
    const on = (author: Account): DenyReason | "allowed" =>
      reasonOf({
        action: "consent.on",
        tag: "bot:on",
        optIn: ok(null),
        comment: note(author, "bot:on"),
      });
    assert.equal(on(alice), "allowed");
    assert.equal(on(bob), "role-too-low");
    assert.equal(on(mallory), "role-too-low");
  });

  it("says role-unreadable when the author's role rests on a source that could not be read", () => {
    const policy = { ...POLICY, sources: LIVE_SOURCES };
    const comment = note(mallory, "bot:fix");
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
    lookup.setPermission(mallory.id, "admin");
    const policy = { ...POLICY, sources: LIVE_SOURCES };
    const comment = note(mallory, "bot:fix");
    const subject = { actor: mallory, repo: REPO };

    const atCommentTime = await readRoleFacts(lookup, LIVE_SOURCES, subject);
    assert.equal(reasonOf({ policy, comment, authorFacts: atCommentTime }), "allowed");

    lookup.setPermission(mallory.id, "read");
    const atActTime = await readRoleFacts(lookup, LIVE_SOURCES, subject);
    assert.equal(reasonOf({ policy, comment, authorFacts: atActTime }), "role-too-low");
  });

  it("applies the matrix per action", () => {
    const cases: [CommandRequest["action"], string, Account, DenyReason | "allowed"][] = [
      ["command.review", "bot:review", alice, "allowed"],
      ["command.review", "bot:review", bob, "role-too-low"],
      ["retry", "bot:retry", alice, "allowed"],
      ["resume-breaker", "bot:resume", alice, "role-too-low"],
      ["resume-breaker", "bot:resume", carol, "allowed"],
    ];
    for (const [action, tag, author, expected] of cases) {
      assert.equal(
        reasonOf({ action, tag, comment: note(author, tag) }),
        expected,
        `${author.login} ${action}`,
      );
    }
  });
});
