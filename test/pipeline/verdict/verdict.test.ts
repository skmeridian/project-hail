import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatResultBlock, parseReviewResult } from "../../../src/pipeline/protocol/index.js";
import type { Finding, ParsedResult, ReviewResult } from "../../../src/pipeline/types.js";
import {
  coverageOf,
  coverageSummary,
  decideVerdict as decide,
  isBlocking,
} from "../../../src/pipeline/verdict.js";
import type { ReviewContext } from "../../../src/pipeline/verdict.js";

/** The nonce of the run under test. */
const N = "n1-0123456789abcdef";

const head = "a".repeat(40);
const other = "b".repeat(40);
const finding = (id: string, severity: Finding["severity"]): Finding => ({
  id,
  severity,
  title: "t",
  body: "b",
});
const decideVerdict = (parsed: ParsedResult<ReviewResult>, expected: string) =>
  decide(parsed, expected, {
    changedFiles: [],
    suppliedInFull: [],
    heldChange: true,
    filesRead: null,
  });
const ok = (value: ReviewResult): ParsedResult<ReviewResult> => ({ ok: true, value });
const result = (verdict: ReviewResult["verdict"], findings: Finding[]): ReviewResult => ({
  verdict,
  head,
  summary: "s",
  findings,
});

describe("decideVerdict", () => {
  it("passes only on an explicit pass with no blocking finding", () => {
    const decision = decideVerdict(ok(result("pass", [])), head);
    assert.equal(decision.verdict, "pass");
    assert.equal(decision.reason, "clean");
  });

  it("keeps minor findings on a pass without blocking it", () => {
    const decision = decideVerdict(ok(result("pass", [finding("F1", "MINOR")])), head);
    assert.equal(decision.verdict, "pass");
    assert.deepEqual(
      decision.minor.map((item) => item.id),
      ["F1"],
    );
    assert.deepEqual(decision.blocking, []);
  });

  for (const severity of ["BLOCKER", "MAJOR"] as const) {
    it(`turns a ${severity} finding into changes even when the reviewer wrote pass`, () => {
      const findings = [finding("F1", "MINOR"), finding("F2", severity)];
      for (const declared of ["pass", "changes"] as const) {
        const decision = decideVerdict(ok(result(declared, findings)), head);
        assert.equal(decision.verdict, "changes");
        assert.equal(decision.reason, "blocking-findings");
        assert.deepEqual(
          decision.blocking.map((item) => item.id),
          ["F2"],
        );
      }
    });
  }

  it("never reads a missing, repeated or invalid result as a pass", () => {
    const answers = [
      "",
      "LGTM, verdict: pass",
      `${formatResultBlock(result("pass", []), N)}\n${formatResultBlock(result("pass", []), N)}`,
      formatResultBlock({ verdict: "pass" }, N),
    ];
    for (const answer of answers) {
      const decision = decideVerdict(parseReviewResult(answer, { nonce: N }), head);
      assert.equal(decision.verdict, "unparseable");
      assert.equal(decision.reason, "no-result");
    }
  });

  it("rejects a result for any other commit", () => {
    const decision = decideVerdict(ok(result("pass", [])), other);
    assert.equal(decision.verdict, "unparseable");
    assert.equal(decision.reason, "wrong-head");
    const blocked = decideVerdict(ok(result("changes", [finding("F1", "BLOCKER")])), other);
    assert.equal(blocked.verdict, "unparseable");
    assert.deepEqual(blocked.blocking, []);
  });

  it("compares the head without regard to case or padding", () => {
    assert.equal(decideVerdict(ok(result("pass", [])), ` ${head.toUpperCase()} `).verdict, "pass");
  });

  it("does not pass a changes verdict that lists nothing blocking", () => {
    for (const findings of [[], [finding("F1", "MINOR")]]) {
      const decision = decideVerdict(ok(result("changes", findings)), head);
      assert.equal(decision.verdict, "unparseable");
      assert.equal(decision.reason, "changes-without-findings");
    }
  });

  it("writes details without model text", () => {
    const noisy = { ...finding("F1", "BLOCKER"), title: "zq-model-text", body: "zq-model-text" };
    const decision = decideVerdict(ok(result("changes", [noisy])), head);
    assert.ok(!decision.detail.includes("zq-model-text"));
  });
});

describe("decideVerdict: a pass must cover every changed file", () => {
  const clean = ok(result("pass", [finding("F1", "MINOR")]));
  const changedFiles = ["src/widgets/a.ts", "src/widgets/b.ts", "src/widgets/c.ts"];
  const context = (
    suppliedInFull: readonly string[],
    filesRead: readonly string[] | null,
  ): ReviewContext => ({ changedFiles, suppliedInFull, heldChange: true, filesRead });

  it("takes no pass from a run that was not given the change, and takes its findings", () => {
    const apart = { ...context(changedFiles, null), heldChange: false };
    const passed = decide(clean, head, apart);
    assert.deepEqual([passed.verdict, passed.reason], ["unparseable", "repaired-pass"]);
    const found = ok(result("changes", [finding("F1", "MAJOR")]));
    assert.equal(decide(found, head, apart).verdict, "changes");
  });

  it("passes when the prompt held every changed file whole", () => {
    assert.equal(decide(clean, head, context(changedFiles, null)).verdict, "pass");
  });

  it("passes when supplied context and reads together cover every changed file", () => {
    const decision = decide(
      clean,
      head,
      context(["src/widgets/a.ts"], ["./src/widgets/b.ts", "src\\widgets\\c.ts", "README.md"]),
    );
    assert.equal(decision.verdict, "pass");
  });

  it("does not pass after reading only some of the changed files", () => {
    for (const filesRead of [null, [], ["src/widgets/b.ts"]]) {
      const decision = decide(clean, head, context(["src/widgets/a.ts"], filesRead));
      assert.equal(decision.verdict, "unparseable");
      assert.equal(decision.reason, "uncovered-files");
    }
  });

  it("does not pass after reading a file that is not part of the change", () => {
    const decision = decide(clean, head, context([], ["README.md"]));
    assert.equal(decision.verdict, "unparseable");
    assert.equal(decision.reason, "uncovered-files");
  });

  it("does not pass when the changed files are not known", () => {
    const decision = decide(clean, head, {
      changedFiles: null,
      suppliedInFull: ["src/widgets/a.ts"],
      heldChange: true,
      filesRead: ["src/widgets/a.ts"],
    });
    assert.equal(decision.verdict, "unparseable");
    assert.equal(decision.reason, "unknown-scope");
  });

  it("keeps blocking findings whatever the coverage", () => {
    const blocked = ok(result("changes", [finding("F1", "BLOCKER")]));
    assert.equal(decide(blocked, head, context([], null)).verdict, "changes");
  });

  it("summarises coverage for the verdict record", () => {
    assert.deepEqual(coverageSummary(context(["src/widgets/a.ts"], ["src/widgets/b.ts"])), {
      filesInDiff: 3,
      filesRead: 2,
      truncated: true,
    });
    assert.deepEqual(coverageSummary(context(changedFiles, null)), {
      filesInDiff: 3,
      filesRead: 3,
      truncated: false,
    });
    assert.deepEqual(coverageOf(context(["src/widgets/a.ts"], null)).uncovered, [
      "src/widgets/b.ts",
      "src/widgets/c.ts",
    ]);
    assert.equal(
      coverageSummary({ changedFiles: null, suppliedInFull: [], heldChange: true, filesRead: null })
        .truncated,
      true,
    );
  });
});

describe("isBlocking", () => {
  it("is true for BLOCKER and MAJOR only", () => {
    assert.equal(isBlocking("BLOCKER"), true);
    assert.equal(isBlocking("MAJOR"), true);
    assert.equal(isBlocking("MINOR"), false);
  });
});
