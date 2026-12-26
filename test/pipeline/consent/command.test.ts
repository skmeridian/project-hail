import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { commandIn, deriveCommandConsent } from "../../../src/pipeline/consent/index.js";
import type { Comment } from "../../../src/forge/types.js";
import type { UnsureText } from "../../../src/pipeline/consent/command.js";
import type { CommandPolicy } from "../../../src/pipeline/consent/index.js";
import { BOT, THREAD, comment, ctx } from "./support.js";

const policy: CommandPolicy = { mode: "command", on: "bot:on", off: "bot:off" };

describe("commandIn", () => {
  it("reads a tag only when it opens a line of prose", () => {
    assert.equal(commandIn(policy, "bot:on"), "on");
    assert.equal(commandIn(policy, "thanks\r\nbot:off\r\n"), "off");
    assert.equal(commandIn(policy, "please bot:on"), null);
    assert.equal(commandIn(policy, "> bot:on"), null);
    assert.equal(commandIn(policy, "```\nbot:on\n```"), null);
    assert.equal(commandIn(policy, "bot:only"), null);
  });

  it("lets off win when a body issues both", () => {
    assert.equal(commandIn(policy, "bot:on\nbot:off"), "off");
    assert.equal(commandIn(policy, "bot:off\nbot:on"), "off");
  });
});

describe("deriveCommandConsent", () => {
  const derive = (comments: ReturnType<typeof comment>[]) =>
    deriveCommandConsent(policy, THREAD, comments, ctx).record;

  it("returns null when no trusted author issued a command", () => {
    assert.equal(derive([]), null);
    assert.equal(derive([comment("alice", "looks good")]), null);
  });

  it("lets the newest trusted command decide", () => {
    const on = comment("alice", "bot:on");
    const off = comment("bob", "bot:off");
    assert.deepEqual(derive([on]), {
      threadKey: THREAD,
      state: "on",
      by: "alice",
      byId: "1001",
      commentId: on.id,
      at: on.createdAt,
    });
    assert.equal(derive([on, off])?.state, "off");
    assert.equal(derive([on, off, comment("alice", "bot:on")])?.state, "on");
  });

  it("ignores commands from untrusted authors and from the bot itself", () => {
    assert.equal(derive([comment("mallory", "bot:on"), comment(BOT, "bot:on")]), null);
    const on = comment("alice", "bot:on");
    // An untrusted bot:off is data too: it cannot stop someone else's loop.
    assert.equal(derive([on, comment("mallory", "bot:off")])?.commentId, on.id);
  });

  it("ignores a command whose author carries a trusted login but not the trusted account id", () => {
    const on = comment("alice", "bot:on");
    assert.equal(derive([{ ...on, author: { login: "alice" } }]), null);
    assert.equal(derive([{ ...on, author: { login: "alice", id: "9999" } }]), null);
    // A renamed trusted account still commands, and the record keeps its id.
    const renamed = derive([{ ...on, author: { login: "alice-renamed", id: "1001" } }]);
    assert.equal(renamed?.byId, "1001");
  });

  it("counts an edited off from its edit, and an on from its creation", () => {
    const early = comment("alice", "bot:off");
    const later = comment("bob", "bot:on");
    const edited = { edited: true, updatedAt: "2027-01-01T00:00:00Z" };
    assert.equal(derive([early, later])?.state, "on");
    assert.equal(derive([{ ...early, ...edited }, later])?.state, "off");
    assert.equal(derive([{ ...early, ...edited, edited: false }, later])?.state, "on");
    // An old comment that is changed to say on does not start what a newer off stopped.
    const on = { ...early, ...edited, body: "bot:on" };
    assert.equal(derive([on, { ...later, body: "bot:off" }])?.state, "off");
  });

  const [mallory, bob] = [comment("mallory", "x").author, comment("bob", "x").author];
  const reading = (parts: Partial<Comment>, ...more: Comment[]) => {
    const { id, author, body, createdAt } = comment("alice", "bot:on");
    const on = { id, author, body, createdAt };
    return deriveCommandConsent(policy, THREAD, [{ ...on, ...parts }, ...more], ctx);
  };

  it("takes an on only from a text that is surely its author's", () => {
    const later = "2027-01-01T00:00:00Z";
    const self = comment("alice", "x").author;
    const table: [string, Partial<Comment>, UnsureText | null][] = [
      ["unchanged", { edited: false }, null],
      ["changed by its author", { edited: true, lastEditor: self }, null],
      ["changed by another trusted account", { edited: true, lastEditor: bob }, null],
      ["changed by a stranger", { edited: true, lastEditor: mallory }, "editor-not-trusted"],
      [
        "changed by a stranger with a trusted login",
        { edited: true, lastEditor: { ...mallory, login: "alice" } },
        "editor-not-trusted",
      ],
      [
        "changed by the bot",
        { edited: true, lastEditor: comment(BOT, "x").author },
        "editor-not-trusted",
      ],
      ["changed by a deleted account", { edited: true, lastEditor: null }, "editor-unknown"],
      ["changed, and no editor is named", { edited: true, updatedAt: later }, "editor-unknown"],
      ["perhaps changed", {}, "editor-unknown"],
      ["changed, by its times", { updatedAt: later }, "editor-unknown"],
      ["hidden", { edited: false, minimized: true }, "hidden"],
      [
        "hidden and changed by its author",
        { edited: true, lastEditor: self, minimized: true },
        "hidden",
      ],
    ];
    for (const [name, parts, reason] of table) {
      const { record, refused } = reading(parts);
      assert.equal(record?.state ?? null, reason === null ? "on" : null, name);
      assert.deepEqual(
        refused.map((one) => one.reason),
        reason === null ? [] : [reason],
        name,
      );
    }
  });

  it("takes an off from any text of a trusted author, changed or hidden", () => {
    for (const parts of [
      { edited: true, lastEditor: mallory },
      { edited: true, lastEditor: null },
      { edited: false, minimized: true },
      {},
    ]) {
      assert.equal(reading({ ...parts, body: "bot:off" }).record?.state, "off");
    }
  });

  it("lets off win over an on of the same second, in either order", () => {
    const off = comment("bob", "bot:off");
    const on = { ...comment("alice", "bot:on"), createdAt: off.createdAt };
    assert.equal(derive([off, on])?.state, "off");
    assert.equal(derive([on, off])?.state, "off");
  });

  it("goes back to an older sure on, and says nothing of a doubtful one that a command follows", () => {
    const on = comment("alice", "bot:on");
    const doubtful = { ...comment("bob", "bot:on"), edited: true, lastEditor: mallory };
    assert.equal(derive([on, doubtful])?.commentId, on.id);
    const after = deriveCommandConsent(policy, THREAD, [doubtful, comment("bob", "bot:on")], ctx);
    assert.equal(after.record?.state, "on");
    assert.deepEqual(after.refused, []);
  });

  it("reads bodies as they are now, so an edited-out command is gone", () => {
    const on = comment("alice", "bot:on");
    assert.equal(derive([{ ...on, body: "never mind" }]), null);
  });
});
