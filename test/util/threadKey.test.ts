import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatThreadKey, parseThreadKey } from "../../src/util/threadKey.js";

describe("formatThreadKey", () => {
  it("formats owner/name#number", () => {
    assert.equal(formatThreadKey("octo-org/widgets", 123), "octo-org/widgets#123");
    assert.equal(formatThreadKey("a/b", 1), "a/b#1");
  });

  it("keeps dots, dashes and underscores in the repository", () => {
    assert.equal(formatThreadKey("my.org/my_repo-2", 42), "my.org/my_repo-2#42");
  });

  it("rejects repositories that are not exactly owner/name", () => {
    for (const repo of ["", "widgets", "/widgets", "octo-org/", "a/b/c", "a//b", "a/b#1"]) {
      assert.throws(() => formatThreadKey(repo, 1), TypeError, `repo ${JSON.stringify(repo)}`);
    }
  });

  it("rejects repositories containing whitespace", () => {
    for (const repo of ["octo org/widgets", " a/b", "a/b ", "a/b\n", "a\t/b", "a/\u00a0b"]) {
      assert.throws(() => formatThreadKey(repo, 1), TypeError, `repo ${JSON.stringify(repo)}`);
    }
  });

  it("rejects numbers that are not positive safe integers", () => {
    for (const n of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      assert.throws(() => formatThreadKey("a/b", n), TypeError, `number ${String(n)}`);
    }
  });
});

describe("parseThreadKey", () => {
  it("parses a well-formed key", () => {
    assert.deepEqual(parseThreadKey("octo-org/widgets#123"), {
      repo: "octo-org/widgets",
      number: 123,
    });
    assert.deepEqual(parseThreadKey("a/b#1"), { repo: "a/b", number: 1 });
  });

  it("round-trips with formatThreadKey", () => {
    const cases: [string, number][] = [
      ["octo-org/widgets", 1],
      ["my.org/my_repo-2", 98765],
      ["a/b", Number.MAX_SAFE_INTEGER],
    ];
    for (const [repo, number] of cases) {
      assert.deepEqual(parseThreadKey(formatThreadKey(repo, number)), { repo, number });
    }
  });

  it("requires exactly one slash in the repository part", () => {
    for (const key of ["widgets#1", "a/b/c#1", "a//b#1", "/b#1", "a/#1", "/#1"]) {
      assert.equal(parseThreadKey(key), null, key);
    }
  });

  it("requires a positive integer without sign, leading zero or fraction", () => {
    for (const key of ["a/b#0", "a/b#-1", "a/b#+1", "a/b#01", "a/b#1.5", "a/b#1e3", "a/b#0x10"]) {
      assert.equal(parseThreadKey(key), null, key);
    }
  });

  it("rejects numbers beyond the safe integer range", () => {
    assert.equal(parseThreadKey("a/b#9007199254740992"), null);
    assert.equal(parseThreadKey(`a/b#${"9".repeat(400)}`), null);
  });

  it("rejects missing parts", () => {
    for (const key of ["", "#", "a/b", "a/b#", "#1", "a/b#abc", "a/b#1#2", "a#b/c#1"]) {
      assert.equal(parseThreadKey(key), null, JSON.stringify(key));
    }
  });

  it("rejects whitespace anywhere, including CR and LF", () => {
    for (const key of [
      " a/b#1",
      "a/b#1 ",
      "a/b #1",
      "a/b# 1",
      "a /b#1",
      "a/b#1\n",
      "a/b#1\r\n",
      "a/b#1\t",
      "a/\u00a0b#1",
      "a/b#1\u2028",
    ]) {
      assert.equal(parseThreadKey(key), null, JSON.stringify(key));
    }
  });

  it("does not accept non-ASCII digits", () => {
    assert.equal(parseThreadKey("a/b#\u0661\u0662"), null);
  });
});
