import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { commandAuthors, currentChecks, sameAccount } from "../../src/forge/types.js";
import type { Actor, CheckRun, Comment } from "../../src/forge/types.js";

const alice: Actor = { login: "alice", id: "1" };
const bob: Actor = { login: "bob", id: "2" };
const base: Comment = {
  id: "9001",
  author: alice,
  body: "bot:fix",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

describe("commandAuthors: edit state", () => {
  it("treats an edit by a deleted account as no command, however the forge spells it", () => {
    // Edited, and the editor's account is gone: no editor is named.
    assert.equal(commandAuthors({ ...base, edited: true, lastEditor: null }), null);
    assert.equal(commandAuthors({ ...base, edited: true }), null);
    // The same comment from a forge that reports no `edited` flag: the timestamps say it changed.
    const later = "2026-01-02T00:00:00Z";
    assert.equal(commandAuthors({ ...base, updatedAt: later, lastEditor: null }), null);
    assert.equal(commandAuthors({ ...base, updatedAt: later }), null);
  });

  it("never reads a missing editor as proof that nothing was edited", () => {
    // `edited: true` wins even when the timestamps happen to agree.
    assert.equal(commandAuthors({ ...base, edited: true, lastEditor: null }), null);
  });

  it("accepts a comment the forge says was never edited", () => {
    assert.deepEqual(commandAuthors({ ...base, edited: false, lastEditor: null }), [alice]);
    assert.deepEqual(commandAuthors({ ...base, edited: false }), [alice]);
    assert.deepEqual(commandAuthors(base), [alice]);
  });

  it("requires the named editor as well as the author", () => {
    assert.deepEqual(commandAuthors({ ...base, edited: true, lastEditor: bob }), [alice, bob]);
    assert.deepEqual(commandAuthors({ ...base, edited: true, lastEditor: alice }), [alice]);
    // A named editor counts even if the flag disagrees.
    assert.deepEqual(commandAuthors({ ...base, edited: false, lastEditor: bob }), [alice, bob]);
  });

  it("refuses a minimized comment whatever its edit state", () => {
    assert.equal(commandAuthors({ ...base, edited: false, minimized: true }), null);
  });
});

describe("commandAuthors: unknown edit state", () => {
  const bare: Comment = { id: "9002", author: alice, body: "bot:fix", createdAt: base.createdAt };

  it("refuses a comment when the forge reports neither an edit flag nor an update time", () => {
    assert.equal(commandAuthors(bare), null);
    assert.equal(commandAuthors({ ...bare, lastEditor: null }), null);
  });

  it("accepts it once either fact says it is unedited", () => {
    assert.deepEqual(commandAuthors({ ...bare, edited: false }), [alice]);
    assert.deepEqual(commandAuthors({ ...bare, updatedAt: bare.createdAt }), [alice]);
  });
});

describe("currentChecks", () => {
  const head = "a".repeat(40);
  const check = (partial: Partial<CheckRun>): CheckRun => ({
    name: "ci",
    status: "completed",
    conclusion: "success",
    ...partial,
  });

  it("does not count a check that names no commit", () => {
    assert.deepEqual(currentChecks([check({ sourceId: "app:1" })], head), []);
  });

  it("counts only checks that name the head", () => {
    const atHead = check({ sourceId: "app:1", headSha: head });
    const stale = check({ sourceId: "app:2", headSha: "b".repeat(40) });
    assert.deepEqual(currentChecks([atHead, stale, check({ sourceId: "app:3" })], head), [atHead]);
  });
});

describe("sameAccount", () => {
  it("compares stable ids when both sides have one", () => {
    // A login re-registered by someone else is a different account.
    assert.equal(sameAccount(alice, { login: "alice", id: "77" }), false);
    // A renamed account is still the same account.
    assert.equal(sameAccount(alice, { login: "alice-renamed", id: "1" }), true);
    assert.equal(sameAccount({ login: "alice" }, alice), true);
    assert.equal(sameAccount({ login: "alice" }, bob), false);
  });

  it("keeps the editor in the list when a login matches but the ids differ", () => {
    const impostor: Actor = { login: "alice", id: "77" };
    assert.deepEqual(commandAuthors({ ...base, edited: true, lastEditor: impostor }), [
      alice,
      impostor,
    ]);
  });
});
