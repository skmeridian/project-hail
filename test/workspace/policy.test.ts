import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { globToRegExp, pathMatcher } from "../../src/workspace/glob.js";
import { scanAddedLines } from "../../src/workspace/inspect.js";
import type { PushedFile, PushFacts, PushPolicy } from "../../src/workspace/policy.js";
import { evaluatePushPolicy } from "../../src/workspace/policy.js";

const POLICY: PushPolicy = {
  protectedPaths: [".github/**", "hail.config.yaml", "prompts/**", "scripts/guard-*.sh"],
  testPaths: ["test/**", "*.test.ts"],
  harnessPaths: ["**/vitest.config.*"],
  lockfiles: [{ lockfile: "pnpm-lock.yaml", manifests: ["package.json"] }],
  maxFiles: 5,
  maxFileBytes: 1000,
  maxChangedLines: 100,
};

const file = (path: string, overrides: Partial<PushedFile> = {}): PushedFile => ({
  path,
  status: "modified",
  mode: "100644",
  oldMode: "100644",
  bytes: 10,
  addedLines: 1,
  deletedLines: 0,
  ...overrides,
});

const facts = (overrides: Partial<PushFacts> = {}): PushFacts => ({
  startHead: "a".repeat(40),
  remoteHead: "a".repeat(40),
  newHead: "b".repeat(40),
  descendsFromStart: true,
  descendsFromRemote: true,
  branch: "topic",
  expectedBranch: "topic",
  files: [file("src/widget.ts")],
  secrets: [],
  rebuiltByHost: [],
  disableMarkers: [],
  testScripts: [],
  testHelpers: [],
  mergedBase: { lost: [], settledByHand: 0, goneFromBranch: [] },
  ...overrides,
});

const rules = (input: PushFacts): string[] =>
  evaluatePushPolicy(input, POLICY).map((violation) => `${violation.rule}:${violation.action}`);

describe("evaluatePushPolicy", () => {
  it("lets a lockfile through that the host rebuilt, and only that one", () => {
    const files = [file("a/pnpm-lock.yaml"), file("b/pnpm-lock.yaml")];
    assert.deepEqual(
      evaluatePushPolicy(facts({ files, rebuiltByHost: ["a/pnpm-lock.yaml"] }), POLICY).map(
        ({ rule, path }) => [rule, path],
      ),
      [["lockfile-without-manifest", "b/pnpm-lock.yaml"]],
    );
  });

  it("hands a base change that was not found to a person, also when nothing could be compared", () => {
    const lost = (found: PushFacts["mergedBase"]["lost"]) =>
      evaluatePushPolicy(
        facts({ mergedBase: { lost: found, settledByHand: 0, goneFromBranch: [] } }),
        POLICY,
      ).map(({ rule, action, path }) => [...[rule, action, path]]);
    assert.deepEqual(lost(["a.ts", "b.ts"]), [
      ["base-change-lost", "needs-human", "a.ts"],
      ["base-change-lost", "needs-human", "b.ts"],
    ]);
    assert.deepEqual(lost("unknown"), [["base-change-lost", "needs-human", undefined]]);
  });

  it("allows an ordinary change", () => {
    assert.deepEqual(rules(facts()), []);
    assert.deepEqual(rules(facts({ files: [file("test/new.test.ts", { status: "added" })] })), []);
    assert.deepEqual(
      rules(facts({ files: [file("test/a.test.ts", { addedLines: 3, onlyNewTests: true })] })),
      [],
    );
  });

  it("needs a human for a change to what runs the tests or to what they expect", () => {
    const harness = facts({ files: [file("packages/a/vitest.config.ts", { status: "added" })] });
    assert.deepEqual(rules(harness), ["harness-changed:needs-human"]);
    assert.deepEqual(evaluatePushPolicy(harness, { ...POLICY, harnessPaths: [] }), []);

    const open = { ...POLICY, mayChangeTests: true };
    const edited = facts({ files: [file("test/a.test.ts", { deletedLines: 2 })] });
    assert.deepEqual(rules(edited), ["test-expectation-changed:needs-human"]);
    assert.deepEqual(evaluatePushPolicy(edited, open), []);
    const gone = facts({ files: [file("test/a.test.ts", { status: "deleted" })] });
    assert.deepEqual(
      evaluatePushPolicy(gone, open).map((violation) => violation.rule),
      ["test-deleted"],
      "allowing test changes does not allow removing a test",
    );
  });

  it("refuses rewritten history and a wrong branch", () => {
    assert.deepEqual(rules(facts({ descendsFromStart: false })), ["history-rewritten:refuse"]);
    assert.deepEqual(rules(facts({ descendsFromRemote: false })), ["history-rewritten:refuse"]);
    assert.deepEqual(rules(facts({ branch: "other" })), ["wrong-branch:refuse"]);
    assert.deepEqual(rules(facts({ branch: null })), ["wrong-branch:refuse"]);
  });

  it("refuses a secret-shaped literal and reports where, never what", () => {
    const found = evaluatePushPolicy(
      facts({ secrets: [{ path: "src/config.ts", line: 12, kind: "assigned-secret" }] }),
      POLICY,
    );
    assert.deepEqual(found, [
      {
        rule: "secret-literal",
        action: "refuse",
        path: "src/config.ts",
        line: 12,
        detail: "an added line looks like a secret (assigned-secret)",
      },
    ]);
  });

  it("routes protected paths to a human, whatever the letter case", () => {
    for (const path of [
      ".github/workflows/ci.yml",
      ".GitHub/workflows/ci.yml",
      "hail.config.yaml",
      "prompts/review.md",
      "scripts/guard-size.sh",
    ]) {
      assert.deepEqual(rules(facts({ files: [file(path)] })), ["protected-path:needs-human"], path);
    }
  });

  it("routes deleted tests and removed test lines to a human", () => {
    assert.deepEqual(
      rules(facts({ files: [file("test/a.test.ts", { status: "deleted", mode: null })] })),
      ["test-deleted:needs-human"],
    );
    assert.deepEqual(rules(facts({ files: [file("src/a.test.ts", { deletedLines: 2 })] })), [
      "test-expectation-changed:needs-human",
    ]);
    // Lines added to an existing test can switch it off as well as removed ones can.
    assert.deepEqual(rules(facts({ files: [file("test/a.test.ts", { addedLines: 1 })] })), [
      "test-expectation-changed:needs-human",
    ]);
    const support = facts({ files: [file("scripts/run.mjs")], testScripts: ["scripts/run.mjs"] });
    assert.deepEqual(rules(support), ["harness-changed:needs-human"]);
    assert.deepEqual(evaluatePushPolicy(support, { ...POLICY, harnessPaths: [] }), []);
    const helper = {
      path: "src/stub.ts",
      basis: "unclear",
      data: false,
      importedBy: "test/a.test.ts",
    } as const;
    const held = facts({ files: [file("src/stub.ts")], testHelpers: [helper] });
    assert.deepEqual(rules(held), ["test-helper-changed:needs-human"]);
    assert.partialDeepStrictEqual(evaluatePushPolicy(held, POLICY), [helper]);
    assert.deepEqual(evaluatePushPolicy(held, { ...POLICY, harnessPaths: [] }), []);
    // Lifting this rule alone opens working code only, never what a test expects.
    const lifted = { ...POLICY, mayChangeTestHelpers: true };
    assert.deepEqual(evaluatePushPolicy(held, lifted), []);
    const expected = { ...held, testHelpers: [{ ...helper, data: true }] };
    assert.deepEqual(
      evaluatePushPolicy(expected, lifted).map(({ rule }) => rule),
      ["test-helper-changed"],
    );
    assert.deepEqual(
      evaluatePushPolicy(support, lifted).map(({ rule }) => rule),
      ["harness-changed"],
    );
    // Binary test data cannot be judged by lines, so it is treated as changed.
    assert.deepEqual(
      rules(facts({ files: [file("test/data.bin", { addedLines: null, deletedLines: null })] })),
      ["test-expectation-changed:needs-human"],
    );
  });

  it("wants a manifest change in the lockfile's directory tree", () => {
    const lock = file("pnpm-lock.yaml");
    assert.deepEqual(rules(facts({ files: [lock] })), ["lockfile-without-manifest:needs-human"]);
    assert.deepEqual(rules(facts({ files: [lock, file("packages/a/package.json")] })), []);
    assert.deepEqual(
      rules(facts({ files: [file("packages/a/pnpm-lock.yaml"), file("packages/b/package.json")] })),
      ["lockfile-without-manifest:needs-human"],
    );
  });

  it("refuses paths inside a git directory and flags links and submodules", () => {
    assert.deepEqual(rules(facts({ files: [file("vendor/.GIT/config")] })), [
      "git-internal-path:refuse",
    ]);
    const added = { status: "added", oldMode: null } as const;
    assert.deepEqual(rules(facts({ files: [file("link", { ...added, mode: "120000" })] })), [
      "special-file:needs-human",
    ]);
    assert.deepEqual(rules(facts({ files: [file("vendor/lib", { ...added, mode: "160000" })] })), [
      "special-file:needs-human",
    ]);
  });

  it("routes added skip markers and early returns in tests to a human", () => {
    const marker = { path: "test/a.test.ts", line: 4 };
    const disabled = facts({ files: [file("test/a.test.ts")], disableMarkers: [marker] });
    assert.deepEqual(rules(disabled), [
      "test-disabled:needs-human",
      "test-expectation-changed:needs-human",
    ]);
    // Being allowed to change tests is not being allowed to switch one off.
    const allowed = evaluatePushPolicy(disabled, { ...POLICY, mayChangeTests: true });
    assert.deepEqual(
      allowed.map(({ rule }) => rule),
      ["test-disabled"],
    );
    // The same text outside the test paths is ordinary code.
    assert.deepEqual(rules(facts({ disableMarkers: [{ path: "src/widget.ts", line: 4 }] })), []);
  });

  it("flags a changed file mode", () => {
    assert.deepEqual(rules(facts({ files: [file("scripts/run.sh", { mode: "100755" })] })), [
      "mode-changed:needs-human",
    ]);
    assert.deepEqual(
      rules(
        facts({
          files: [file("scripts/new.sh", { status: "added", oldMode: null, mode: "100755" })],
        }),
      ),
      [],
    );
  });

  it("enforces the size caps", () => {
    assert.deepEqual(rules(facts({ files: [file("src/big.bin", { bytes: 1001 })] })), [
      "file-too-large:refuse",
    ]);
    assert.deepEqual(
      rules(facts({ files: [file("src/a.ts", { addedLines: 60, deletedLines: 41 })] })),
      ["diff-too-large:refuse"],
    );
    const many = Array.from({ length: 6 }, (_, i) => file(`src/f${String(i)}.ts`));
    assert.deepEqual(rules(facts({ files: many })), ["too-many-files:refuse"]);
  });
});

describe("glob", () => {
  it("matches segments, any depth and bare file names", () => {
    assert.equal(globToRegExp("src/*.ts").test("src/a.ts"), true);
    assert.equal(globToRegExp("src/*.ts").test("src/sub/a.ts"), false);
    assert.equal(globToRegExp("src/**/*.ts").test("src/a.ts"), true);
    assert.equal(globToRegExp("src/**/*.ts").test("src/sub/deep/a.ts"), true);
    assert.equal(globToRegExp("docs/**").test("docs/a/b.md"), true);
    assert.equal(globToRegExp("docs/**").test("docs2/a.md"), false);
    assert.equal(globToRegExp("*.lock").test("deep/dir/yarn.lock"), true);
    assert.equal(globToRegExp("a?.txt").test("ab.txt"), true);
    assert.equal(globToRegExp("a?.txt").test("a/.txt"), false);
    assert.equal(globToRegExp("a.b").test("aXb"), false);
    assert.equal(pathMatcher([])("anything"), false);
  });
});

describe("scanAddedLines", () => {
  // Built at run time so no secret-shaped literal exists in this file.
  const secretLine = `pass${"word"} = "${"a1".repeat(12)}"`;

  it("reports the file and the new line number of a secret-shaped added line", () => {
    const patch = [
      "diff --git a/src/config.ts b/src/config.ts",
      "--- a/src/config.ts",
      "+++ b/src/config.ts",
      "@@ -4,0 +5,2 @@",
      "+const harmless = 1;",
      `+${secretLine}`,
      "@@ -9 +11 @@",
      `-${secretLine}`,
      "+const also = 2;",
      "",
    ].join("\r\n");
    assert.deepEqual(scanAddedLines(patch).secrets, [
      { path: "src/config.ts", line: 6, kind: "assigned-secret" },
    ]);
  });

  it("is not fooled by added content that looks like a diff header", () => {
    const patch = [
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -0,0 +1,3 @@",
      "+++ b/elsewhere.txt",
      "+@@ -1 +1 @@",
      `+${secretLine}`,
      "",
    ].join("\n");
    assert.deepEqual(scanAddedLines(patch).secrets, [
      { path: "notes.txt", line: 3, kind: "assigned-secret" },
    ]);
  });

  it("finds the ways a test is switched off, and not ordinary lines", () => {
    const added = [
      'it.skip("works", () => {',
      "describe.only('widgets', () => {",
      "  xit('later', () => {});",
      "    return;",
      "@pytest.mark.skip(reason='later')",
      "  t.Skip()",
      "#[ignore]",
      'it("works", () => {',
      "  return value;",
      "const skipped = 1;",
    ];
    const header = [
      "--- a/test/a.test.ts",
      "+++ b/test/a.test.ts",
      `@@ -0,0 +1,${String(added.length)} @@`,
    ];
    const patch = header.concat(added.map((line) => `+${line}`)).join("\n");
    assert.deepEqual(
      scanAddedLines(patch).disableMarkers.map((marker) => marker.line),
      [1, 2, 3, 4, 5, 6, 7],
    );
  });
});
