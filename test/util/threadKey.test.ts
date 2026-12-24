import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatDedupeKey,
  formatThreadKey,
  isValidForgeId,
  isValidRepoSlug,
  parseThreadKey,
} from "../../src/util/threadKey.js";

describe("formatThreadKey", () => {
  it("formats owner/name#number", () => {
    assert.equal(formatThreadKey("octo-org/widgets", 123), "octo-org/widgets#123");
    assert.equal(formatThreadKey("a/b", 1), "a/b#1");
  });

  it("keeps dots, dashes and underscores in the repository", () => {
    assert.equal(formatThreadKey("my.org/my_repo-2", 42), "my.org/my_repo-2#42");
  });

  it("accepts multi-segment slugs", () => {
    assert.equal(formatThreadKey("group/sub/project", 7), "group/sub/project#7");
    assert.equal(formatThreadKey("org/project/repo", 3, "ado"), "org/project/repo#3@ado");
  });

  it("appends the forge id only when one is given", () => {
    assert.equal(
      formatThreadKey("octo-org/widgets", 5, "gitlab-main"),
      "octo-org/widgets#5@gitlab-main",
    );
    for (const id of ["", "-x", ".x", "a b", "a@b", "a:b", "a/b", "a#b"]) {
      assert.throws(() => formatThreadKey("a/b", 1, id), TypeError, JSON.stringify(id));
    }
  });

  it("rejects malformed slugs", () => {
    for (const repo of [
      "",
      "widgets",
      "/widgets",
      "octo-org/",
      "a//b",
      "a/b#1",
      "a/b/",
      "a:b/c",
      "a/b@c",
      "a/b:c",
    ]) {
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

  it("parses multi-segment slugs and forge suffixes", () => {
    assert.deepEqual(parseThreadKey("group/sub/project#7"), {
      repo: "group/sub/project",
      number: 7,
    });
    assert.deepEqual(parseThreadKey("org/project/repo#3@ado"), {
      repo: "org/project/repo",
      number: 3,
      forgeId: "ado",
    });
    const plain = parseThreadKey("a/b#1");
    assert.ok(plain !== null && !("forgeId" in plain));
    assert.deepEqual(parseThreadKey(formatThreadKey("a/b", 9, "gl.self_1")), {
      repo: "a/b",
      number: 9,
      forgeId: "gl.self_1",
    });
  });

  it("rejects malformed forge suffixes and delimiter characters in slugs", () => {
    for (const key of [
      "a/b#1@",
      "a/b#1@-x",
      "a/b#1@x@y",
      "a/b#1@x y",
      "a/b#1@x:y",
      "a@x/b#1",
      "a:x/b#1",
      "a/b:c#1",
      "a/b@c#1",
    ]) {
      assert.equal(parseThreadKey(key), null, key);
    }
  });

  it("requires at least two non-empty slug segments", () => {
    for (const key of ["widgets#1", "a//b#1", "/b#1", "a/#1", "/#1", "a/b/#1"]) {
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

describe("isValidRepoSlug and isValidForgeId", () => {
  it("agree with the key grammar", () => {
    assert.equal(isValidRepoSlug("octo-org/widgets"), true);
    assert.equal(isValidRepoSlug("group/sub/project"), true);
    assert.equal(isValidRepoSlug("widgets"), false);
    assert.equal(isValidRepoSlug("a/b\n"), false);
    assert.equal(isValidForgeId("github"), true);
    assert.equal(isValidForgeId("gl-2.self_hosted"), true);
    assert.equal(isValidForgeId("_x"), false);
    assert.equal(isValidForgeId("x\n"), false);
  });
});

describe("formatDedupeKey", () => {
  it("joins thread key, kind and optional discriminator", () => {
    assert.equal(
      formatDedupeKey("octo-org/widgets#4", "pr.synchronize"),
      "octo-org/widgets#4:pr.synchronize",
    );
    assert.equal(formatDedupeKey("a/b#4@gl", "comment", "9001"), "a/b#4@gl:comment:9001");
    assert.equal(
      formatDedupeKey("octo-org/widgets", "reconcile.repo"),
      "octo-org/widgets:reconcile.repo",
    );
  });

  it("keeps the thread key as the prefix before the first colon", () => {
    const key = formatDedupeKey("a/b#4", "push", "refs/heads/x:y");
    assert.equal(key.slice(0, key.indexOf(":")), "a/b#4");
  });

  it("rejects parts that would make the key ambiguous", () => {
    assert.throws(() => formatDedupeKey("a:b/c#1", "push"), TypeError);
    assert.throws(() => formatDedupeKey("", "push"), TypeError);
    assert.throws(() => formatDedupeKey("a/b#1", ""), TypeError);
    assert.throws(() => formatDedupeKey("a/b#1", "run:fixer"), TypeError);
    assert.throws(() => formatDedupeKey("a/b#1", "push", ""), TypeError);
    assert.throws(() => formatDedupeKey("a/b#1", "push", "x y"), TypeError);
    assert.throws(() => formatDedupeKey("a/b#1 ", "push"), TypeError);
  });
});
