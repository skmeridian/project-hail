import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { commandAuthors, currentChecks } from "../../src/forge/types.js";
import { maybeSameAccount, surelySameAccount } from "../../src/forge/types.js";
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

describe("the same account", () => {
  const noId: Actor = { login: "alice" };
  const impostor: Actor = { login: "alice", id: "77" };
  const renamed: Actor = { login: "alice-renamed", id: "1" };

  it("is sure only by a stable id on both sides, and possible while a login says so", () => {
    for (const [other, surely, maybe] of [
      [renamed, true, true],
      // A login registered again by somebody else is a different account.
      [impostor, false, false],
      [noId, false, true],
      [{ login: "Alice", id: "" }, false, true],
      [bob, false, false],
      [{ login: "bob" }, false, false],
    ] as const) {
      const name = JSON.stringify(other);
      assert.equal(surelySameAccount(alice, other), surely, name);
      assert.equal(surelySameAccount(other, alice), surely, name);
      assert.equal(maybeSameAccount(alice, other), maybe, name);
      assert.equal(maybeSameAccount(other, alice), maybe, name);
    }
    assert.equal(surelySameAccount(noId, noId), false);
    assert.equal(surelySameAccount({ login: "a", id: "" }, { login: "a", id: "" }), false);
  });

  it("keeps an editor in the list unless the id shows that it is the author", () => {
    const authors = (lastEditor: Actor) => commandAuthors({ ...base, edited: true, lastEditor });
    assert.deepEqual(authors(renamed), [alice]);
    assert.deepEqual(authors(impostor), [alice, impostor]);
    assert.deepEqual(authors(noId), [alice, noId]);
  });
});
