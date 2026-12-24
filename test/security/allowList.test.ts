import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isAllowed, parseAllowList, pragmaRules } from "../../src/security/allowList.js";
import { matchesPath } from "../../src/security/pathMatch.js";

describe("parseAllowList", () => {
  it("accepts entries with a path, a rule or both, and defaults to nothing allowed", () => {
    assert.deepEqual(parseAllowList({}), { allow: [], inlinePragma: false });
    const list = parseAllowList({
      allow: [
        { path: "docs/**", reason: "examples" },
        { rule: "jwt", reason: "not used here" },
        { path: ".env.example", rule: "connection-string", reason: "dev database" },
      ],
      inline_pragma: true,
    });
    assert.equal(list.inlinePragma, true);
    assert.ok(isAllowed(list, "private-key", "docs/a/b.md"));
    assert.ok(isAllowed(list, "jwt", "src/x.ts"));
    assert.ok(isAllowed(list, "connection-string", ".env.example"));
    assert.ok(!isAllowed(list, "assigned-secret", ".env.example"));
    assert.ok(!isAllowed(list, "private-key", "src/x.ts"));
  });

  it("rejects unknown keys, unknown rule ids, empty entries and missing reasons", () => {
    const bad: unknown[] = [
      null,
      [],
      { allow_all: true },
      { allow: [{ rule: "no-such-rule", reason: "typo" }] },
      { allow: [{ reason: "covers nothing" }] },
      { allow: [{ path: "docs/**" }] },
      { allow: [{ path: "docs/**", reason: "" }] },
      { allow: [{ path: "docs/**", reason: "x", extra: 1 }] },
      { inline_pragma: "yes" },
    ];
    for (const input of bad) {
      assert.throws(() => parseAllowList(input), /invalid secret-scan allow-list/u);
    }
  });
});

describe("pragmaRules", () => {
  it("returns the named rules and nothing for a bare pragma", () => {
    assert.deepEqual(pragmaRules("x = 1 // hail:allow-secret jwt  assigned-secret"), [
      "jwt",
      "assigned-secret",
    ]);
    assert.deepEqual(pragmaRules("x = 1 // hail:allow-secret"), []);
    assert.deepEqual(pragmaRules("x = 1"), []);
  });
});

describe("matchesPath", () => {
  it("matches globs against the whole path, or the file name when the pattern has no slash", () => {
    const cases: [string, string, boolean][] = [
      ["*.pem", "certs/deep/server.pem", true],
      ["*.pem", "certs/server.pem.txt", false],
      ["docs/**", "docs/a/b.md", true],
      ["docs/**", "src/docs/a.md", false],
      ["**/fixtures/*.json", "test/fixtures/a.json", true],
      ["**/fixtures/*.json", "fixtures/a.json", true],
      ["**/fixtures/*.json", "test/fixtures/deep/a.json", false],
      ["src/*.ts", "src/a.ts", true],
      ["src/*.ts", "src/a/b.ts", false],
      ["src/?.ts", "src/a.ts", true],
      ["a.b", "axb", false],
      [".github/workflows/ci.yml", ".github\\workflows\\ci.yml", true],
      ["SRC/*.ts", "src/a.ts", false],
      ["", "a", false],
    ];
    for (const [pattern, path, expected] of cases) {
      assert.equal(matchesPath(pattern, path), expected, `${pattern} vs ${path}`);
    }
  });
});
