import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isFullSha, isSafeBranchName, isSafeSourceRef } from "../../src/workspace/refs.js";

describe("isSafeBranchName", () => {
  it("accepts ordinary branch names", () => {
    for (const name of ["main", "feature/add-widgets", "fix_1.2", "user/topic/part-2"]) {
      assert.equal(isSafeBranchName(name), true, name);
    }
  });

  it("rejects names git would read as an option or a revision expression", () => {
    for (const name of [
      "",
      "-main",
      "--upload-pack=x",
      "a..b",
      "a:b",
      "a^1",
      "a~1",
      "a b",
      "a\tb",
      "a\nb",
      "a\\b",
      "a?",
      "a*",
      "a[b",
      "@",
      "a@{1}",
      "/a",
      "a/",
      "a//b",
      ".hidden",
      "a/.b",
      "a.lock",
      "a.lock/b",
      "a.",
      "x".repeat(256),
    ]) {
      assert.equal(isSafeBranchName(name), false, JSON.stringify(name));
    }
  });
});

describe("isSafeSourceRef", () => {
  it("accepts a plain ref and nothing that could choose a destination", () => {
    assert.equal(isSafeSourceRef("refs/pull/7/head"), true);
    assert.equal(isSafeSourceRef("refs/heads/main"), true);
    assert.equal(isSafeSourceRef("+refs/pull/7/head"), false);
    assert.equal(isSafeSourceRef("refs/pull/7/head:refs/heads/main"), false);
    assert.equal(isSafeSourceRef("refs/heads/*"), false);
    assert.equal(isSafeSourceRef("main"), false);
  });
});

describe("isFullSha", () => {
  it("accepts only full lower-case hex ids", () => {
    assert.equal(isFullSha("a".repeat(40)), true);
    assert.equal(isFullSha("0".repeat(64)), true);
    assert.equal(isFullSha("a".repeat(39)), false);
    assert.equal(isFullSha("A".repeat(40)), false);
    assert.equal(isFullSha("HEAD"), false);
  });
});
