import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { commandIn, deriveCommandConsent } from "../../../src/pipeline/consent/index.js";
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
    deriveCommandConsent(policy, THREAD, comments, ctx);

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

  it("reads bodies as they are now, so an edited-out command is gone", () => {
    const on = comment("alice", "bot:on");
    assert.equal(derive([{ ...on, body: "never mind" }]), null);
  });
});
