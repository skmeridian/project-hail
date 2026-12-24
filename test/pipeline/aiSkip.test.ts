import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  ConflictInputs,
  FixInputs,
  PathClass,
  ReviewInputs,
} from "../../src/pipeline/aiSkip.js";
import {
  aiSkippedEvent,
  classifyPaths,
  matchesGlob,
  shouldFix,
  shouldResolveWithAgent,
  shouldReview,
} from "../../src/pipeline/aiSkip.js";

const RUN = { run: true };
const skip = (reason: string) => ({ run: false, reason });

const DOCS: PathClass = { name: "docs", patterns: ["docs/**", "**/*.md"], review: "skip" };
const TESTS: PathClass = { name: "tests", patterns: ["test/**"], review: "review" };

describe("matchesGlob", () => {
  const cases: [string, string, boolean][] = [
    ["docs/**", "docs/a.md", true],
    ["docs/**", "docs/deep/er/a.md", true],
    ["docs/**", "src/docs/a.md", false],
    ["**/*.md", "README.md", true],
    ["**/*.md", "a/b/c.md", true],
    ["*.md", "a/b.md", false],
    ["*.md", "b.md", true],
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/a/b.ts", false],
    ["src/?.ts", "src/a.ts", true],
    ["src/?.ts", "src/ab.ts", false],
    ["pnpm-lock.yaml", "pnpm-lock.yaml", true],
    ["pnpm-lock.yaml", "pnpm-lockXyaml", false],
    ["**/package-lock.json", "web/package-lock.json", true],
    ["a+(b).txt", "a+(b).txt", true],
    ["docs/**", "docs\\win\\a.md", true],
    ["docs/**", "Docs/a.md", false],
  ];
  for (const [pattern, path, expected] of cases) {
    it(`${pattern} ${expected ? "matches" : "does not match"} ${path}`, () => {
      assert.equal(matchesGlob(pattern, path), expected);
    });
  }
});

describe("classifyPaths", () => {
  it("needs every file in one class", () => {
    assert.equal(classifyPaths(["docs/a.md", "README.md"], [DOCS, TESTS]), DOCS);
    assert.equal(classifyPaths(["test/a.ts"], [DOCS, TESTS]), TESTS);
    assert.equal(classifyPaths(["docs/a.md", "src/a.ts"], [DOCS, TESTS]), null);
    assert.equal(classifyPaths(["docs/a.md", "test/a.ts"], [DOCS, TESTS]), null);
    assert.equal(classifyPaths([], [DOCS]), null);
    assert.equal(classifyPaths(["docs/a.md"], []), null);
  });
});

describe("shouldReview", () => {
  const base: ReviewInputs = {
    headSha: "aaa111",
    reviewedHeads: ["000000"],
    headTree: "tree-2",
    settledTrees: ["tree-1"],
    securityPaths: [".github/**", "**/auth/**", "package.json"],
    carry: null,
    changedFiles: ["src/a.ts"],
    pathClasses: [DOCS, TESTS],
    explicitRequest: false,
  };
  const cases: [string, Partial<ReviewInputs>, object][] = [
    ["a new head with code changes", {}, RUN],
    [
      "a head that already has a verdict",
      { reviewedHeads: ["000000", "aaa111"] },
      skip("review-recorded-for-head"),
    ],
    [
      "a recorded head even on explicit request",
      { reviewedHeads: ["aaa111"], explicitRequest: true },
      skip("review-recorded-for-head"),
    ],
    [
      "content that was already reviewed under another commit id",
      { settledTrees: ["tree-1", "tree-2"] },
      skip("review-recorded-for-tree"),
    ],
    [
      "settled content even on explicit request",
      { settledTrees: ["tree-2"], explicitRequest: true },
      skip("review-recorded-for-tree"),
    ],
    ["an unreadable tree", { headTree: undefined, settledTrees: ["tree-2"] }, RUN],
    ["unreadable settled trees", { settledTrees: undefined }, RUN],
    ["an empty diff", { changedFiles: [] }, skip("empty-diff")],
    [
      "a docs change that also touches CI configuration",
      { changedFiles: ["docs/a.md", ".github/workflows/ci.md"] },
      RUN,
    ],
    [
      "a markdown file under a security-relevant path",
      { changedFiles: ["src/auth/NOTES.md"] },
      RUN,
    ],
    [
      "a docs-only change with no path class configured",
      { changedFiles: ["docs/a.md"], pathClasses: [] },
      RUN,
    ],
    [
      "a provable carry",
      { carry: { cleanBaseMerge: true, filesDisjoint: true } },
      skip("approval-carried"),
    ],
    [
      "a base merge touching the same files",
      { carry: { cleanBaseMerge: true, filesDisjoint: false } },
      RUN,
    ],
    [
      "a non-clean merge with disjoint files",
      { carry: { cleanBaseMerge: false, filesDisjoint: true } },
      RUN,
    ],
    [
      "a carry overridden by explicit request",
      { carry: { cleanBaseMerge: true, filesDisjoint: true }, explicitRequest: true },
      RUN,
    ],
    [
      "a docs-only change",
      { changedFiles: ["docs/a.md", "CHANGELOG.md"] },
      skip("path-class-docs"),
    ],
    [
      "a docs-only change on explicit request",
      { changedFiles: ["docs/a.md"], explicitRequest: true },
      RUN,
    ],
    ["a class configured to review", { changedFiles: ["test/a.ts"] }, RUN],
    ["docs mixed with code", { changedFiles: ["docs/a.md", "src/a.ts"] }, RUN],
    // Fail open: an unreadable fact never causes a skip.
    [
      "an unreadable head",
      { headSha: undefined, reviewedHeads: ["aaa111"], changedFiles: [] },
      RUN,
    ],
    ["unreadable verdicts", { reviewedHeads: undefined }, RUN],
    ["an unreadable carry", { carry: undefined }, RUN],
    ["unreadable files", { changedFiles: undefined }, RUN],
  ];
  for (const [name, over, expected] of cases) {
    it(name, () => {
      assert.deepEqual(shouldReview({ ...base, ...over }), expected);
    });
  }
});

describe("shouldFix", () => {
  const blocker = { id: "f1", severity: "BLOCKER", answered: false } as const;
  const minor = { id: "f2", severity: "MINOR", answered: false } as const;
  const answered = { id: "f3", severity: "MAJOR", answered: true } as const;
  const base: FixInputs = {
    findings: [blocker],
    minSeverity: "MAJOR",
    failingChecks: 0,
    hostExplainedFailure: null,
    contextFingerprint: "fp-2",
    attemptedFingerprints: ["fp-1"],
  };
  const cases: [string, Partial<FixInputs>, object][] = [
    ["an open blocker", {}, RUN],
    [
      "an open finding exactly at the threshold",
      { findings: [{ ...minor, severity: "MAJOR" }] },
      RUN,
    ],
    ["no findings and green checks", { findings: [] }, skip("no-findings")],
    ["only answered findings", { findings: [answered] }, skip("all-findings-answered")],
    [
      "only findings below the threshold",
      { findings: [minor, answered] },
      skip("findings-below-threshold"),
    ],
    [
      "minor findings when the threshold is MINOR",
      { findings: [minor], minSeverity: "MINOR" },
      RUN,
    ],
    ["failing checks without findings", { findings: [], failingChecks: 2 }, RUN],
    [
      "checks red because the base is red",
      { findings: [], failingChecks: 1, hostExplainedFailure: "base-also-failing" },
      skip("checks-base-also-failing"),
    ],
    [
      "checks that did not run",
      { findings: [answered], failingChecks: 1, hostExplainedFailure: "check-infrastructure" },
      skip("checks-check-infrastructure"),
    ],
    [
      "explained checks but an open blocker",
      { failingChecks: 1, hostExplainedFailure: "check-pending" },
      RUN,
    ],
    [
      "an explanation with no failing checks",
      { findings: [], hostExplainedFailure: "check-pending" },
      skip("no-findings"),
    ],
    [
      "the same context as a previous attempt",
      { contextFingerprint: "fp-1" },
      skip("no-new-information"),
    ],
    [
      "the same context even with unreadable findings",
      { contextFingerprint: "fp-1", findings: undefined },
      skip("no-new-information"),
    ],
    ["unreadable findings", { findings: undefined }, RUN],
    ["unreadable checks", { findings: [], failingChecks: undefined }, RUN],
  ];
  for (const [name, over, expected] of cases) {
    it(name, () => {
      assert.deepEqual(shouldFix({ ...base, ...over }), expected);
    });
  }
});

describe("shouldResolveWithAgent", () => {
  const base: ConflictInputs = {
    trialMerge: "conflicted",
    conflictedFiles: ["src/a.ts"],
    lockfilePatterns: ["pnpm-lock.yaml", "**/package-lock.json"],
  };
  const cases: [string, Partial<ConflictInputs>, object][] = [
    ["a real content conflict", {}, RUN],
    ["a clean trial merge", { trialMerge: "clean", conflictedFiles: [] }, skip("merges-cleanly")],
    [
      "a clean trial merge with an unreadable file list",
      { trialMerge: "clean", conflictedFiles: undefined },
      skip("merges-cleanly"),
    ],
    ["a conflicted merge that lists no files", { conflictedFiles: [] }, skip("merges-cleanly")],
    [
      "a lockfile-only conflict",
      { conflictedFiles: ["pnpm-lock.yaml", "web/package-lock.json"] },
      skip("lockfile-only"),
    ],
    ["a lockfile plus a source file", { conflictedFiles: ["pnpm-lock.yaml", "src/a.ts"] }, RUN],
    ["no configured lockfiles", { conflictedFiles: ["pnpm-lock.yaml"], lockfilePatterns: [] }, RUN],
    ["an unreadable trial merge", { trialMerge: undefined }, RUN],
    ["an unreadable file list", { conflictedFiles: undefined }, RUN],
  ];
  for (const [name, over, expected] of cases) {
    it(name, () => {
      assert.deepEqual(shouldResolveWithAgent({ ...base, ...over }), expected);
    });
  }
});

describe("aiSkippedEvent", () => {
  it("logs every skip under the stable name and nothing for a run", () => {
    assert.equal(aiSkippedEvent("reviewer", "octo-org/widgets#7", { run: true }), null);
    assert.deepEqual(
      aiSkippedEvent("reviewer", "octo-org/widgets#7", { run: false, reason: "empty-diff" }),
      {
        name: "ai.skipped",
        fields: { role: "reviewer", reason: "empty-diff", thread: "octo-org/widgets#7" },
      },
    );
  });
});
